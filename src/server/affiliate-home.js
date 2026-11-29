/* Admin Home for the affiliate business (owner, 2026-11-14: "this site was made for an e-commerce product, now we sell
 * affiliate offers for car insurance — give us a better home"). One read: GET /api/admin/home?range=today|yesterday|7|30|custom (&from=&to=, YYYY-MM-DD Eastern; days=1|7|30 still works).
 *
 * The funnel it reports is the real one this site runs:
 *   visitors (visits) -> started a form (ins_lead_drafts) -> completed lead (ins_leads) -> clicked a partner offer
 *   (ins_offer_clicks via /out/<id>, plus /go click-outs that went straight to a single offer link: clickouts.outcome='sent').
 * Each number is compared with the same span just before it. Days are bucketed in US Eastern time, because the traffic
 * is US. No revenue: the partners send no payout data back yet, and a made-up figure would mislead.
 */
import { VERTICALS } from "./offers-data.js";
import { classifySource } from "./lead-source.js";

/* Landing pages (one tap -> partner via /go/compare). Their clicks are told apart by the click's detail. */
const LANDING = [
  { path: "/compare-auto-insurance", label: "Compare page (age buttons)", isClick: (d, lp) => /^age /.test(d || "") && (!lp || lp === "/compare-auto-insurance") },
  { path: "/compare-car-rates", label: "Compare rates page (no \"insurance\" wording)", isClick: (d, lp) => lp === "/compare-car-rates" },
  { path: "/your-quotes", label: "WhatsApp last step (/your-quotes)", isClick: (d) => d === "whatsapp" },
  { path: "/your-request", label: "WhatsApp template link (/your-request)", isClick: (d, lp) => lp === "/your-request" },
];
/* Owner, 2026-11-20: the landing panel counts only paid / WhatsApp traffic. Direct and untagged hits, India (the
   team's own visits) and test clicks are left out, and the panel says how many were hidden. */
const PLATFORMS = [
  ["facebook", "Facebook"], ["instagram", "Instagram"], ["audience_network", "Audience Network"], ["meta_other", "Meta, other placements"],
  ["meta_unknown", "Meta ads, placement not tagged"], ["whatsapp", "WhatsApp"],
];
const TEAM_COUNTRY = /^(india|in)$/i;
/* A test is a tag that ENDS in "test" (test, fb_test, whatsapp_test: our own checks). Owner, 2026-11-29: "pass the
   miami click as real, I am segregating India and USA" - the WhatsApp campaigns are named "Test Campaign N/.../Florida"
   and their links carry utm_source test_florida, test_arizona ...; those are real US recipients (India is still left out
   as the team). Click ids: any "test" still marks a test. */
const TEST_TAG = /(^|[_\-\s.])test$/i, TEST_ID = /test/i;
/* Facebook vs Instagram needs the ad link's utm_source ({{site_source_name}} gives fb / ig / an / msg);
   a Meta click with only fbclid can't be split, so it is counted as "placement not tagged". */
function platformOf(utmSource, source, fbclid) {
  const us = String(utmSource || "").toLowerCase().trim();
  if (source === "whatsapp" || /whatsapp/.test(us) || us === "wa") return "whatsapp";
  if (/^(fb|facebook|facebook_ads|fb_ads|messenger|msg)$/.test(us)) return "facebook";
  if (/^(ig|instagram|instagram_ads|ig_ads)$/.test(us)) return "instagram";
  if (/^(an|audience_network)$/.test(us)) return "audience_network";
  if (/^(meta|meta_ads|threads)$/.test(us)) return "meta_other";
  if (source === "meta" || String(fbclid || "").trim()) return "meta_unknown";
  return "other";
}

const TZ = "America/New_York";
const BOT = /bot|crawl|spider|slurp|facebookexternalhit|meta-externalagent|preview|headless|lighthouse|python|curl|wget/i;

const dayKey = (iso) => {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)); }
  catch { return String(iso).slice(0, 10); }
};
/* Date ranges (owner, 2026-11-20: "show today, yesterday and custom instead of 24 hours"). Days are US Eastern. */
const nyOffset = (t) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
};
const nyMidnight = (ymd) => { const [y, m, d] = ymd.split("-").map(Number); const g = Date.UTC(y, m - 1, d); return g - nyOffset(g - nyOffset(g)); };
const addDay = (ymd, n) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const prettyDay = (ymd) => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const YMD = /^\d{4}-\d{2}-\d{2}$/;
function resolveRange(q, now) {
  const today = dayKey(new Date(now).toISOString()), live = now + 60000;
  let range = q.get("range") || String(q.get("days") || "7");
  if (range === "custom") {
    let from = q.get("from") || "", to = q.get("to") || "";
    if (!YMD.test(from) || !YMD.test(to)) range = "7";
    else {
      if (to > today) to = today;
      if (from > to) [from, to] = [to, from];
      if (nyMidnight(to) - nyMidnight(from) > 366 * 86400000) from = addDay(to, -366);
      const since = nyMidnight(from), until = Math.min(nyMidnight(addDay(to, 1)), live);
      const n = Math.round((nyMidnight(addDay(to, 1)) - since) / 86400000);
      const prevSince = nyMidnight(addDay(from, -n));
      const one = from === to;
      return { range, from, to, days: n, since, until, prevSince, prevUntil: since,
        title: one ? "on " + prettyDay(from) : "from " + prettyDay(from) + " to " + prettyDay(to),
        prevLabel: one ? "vs the day before" : "vs the " + n + " days before" };
    }
  }
  if (range === "today" || range === "yesterday") {
    const day = range === "today" ? today : addDay(today, -1);
    const since = nyMidnight(day), until = range === "today" ? live : nyMidnight(today);
    const prevSince = nyMidnight(addDay(day, -1));
    return { range, from: day, to: day, days: 1, since, until, prevSince,
      prevUntil: range === "today" ? prevSince + (now - since) : since,
      title: range, prevLabel: range === "today" ? "vs yesterday by this time" : "vs the day before" };
  }
  const d = [1, 7, 30].includes(Number(range)) ? Number(range) : 7, span = d * 86400000;
  return { range: String(d), from: dayKey(new Date(now - span).toISOString()), to: today, days: d, since: now - span, until: live,
    prevSince: now - 2 * span, prevUntil: now - span,
    title: d === 1 ? "in the last 24 hours" : "in the last " + d + " days", prevLabel: d === 1 ? "vs the 24 hours before" : "vs the " + d + " days before" };
}
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const mask = (first, last) => {
  const f = String(first || "").trim(), l = String(last || "").trim();
  if (!f && !l) return "";
  return (f ? f.charAt(0).toUpperCase() + f.slice(1, 12).toLowerCase() : "") + (l ? " " + l.charAt(0).toUpperCase() + "." : "");
};

export function createAffiliateHome({ db, getSetting, config, isAuthed, send, wacrm = null }) {
  // offer id -> { name, vertical label }
  const OFFER = {}, VLABEL = {};
  let activeOffers = 0, pausedOffers = 0;
  for (const [vk, v] of Object.entries(VERTICALS)) {
    VLABEL[vk] = v.label;
    for (const o of v.offers || []) {
      OFFER[vk + ":" + o.id] = o.adminName || o.name;   // the partner's real name in admin
      if (!OFFER[o.id]) OFFER[o.id] = o.adminName || o.name;
      if (o.paused || v.hidden) pausedOffers++; else activeOffers++;   // hidden industry (debt relief) = off the site
    }
  }
  const has = (t) => { try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t); } catch { return false; } };
  const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };
  const one = (sql, ...a) => { try { return db.prepare(sql).get(...a) || {}; } catch { return {}; } };

  /* Real traffic only (owner, 2026-11-20): every Home number counts Meta (Facebook, Instagram, Audience Network)
     and WhatsApp traffic, and leaves out India (the team), test tags, bots and direct/untagged hits. A row's
     country comes from its visit (by session id). ?all=1 shows everything, for checking. */
  const geoOf = (sid, cache) => {
    if (!sid) return "";
    if (cache.has(sid)) return cache.get(sid);
    const g = one("SELECT geo_country g FROM visits WHERE session_id = ?", sid).g || "";
    cache.set(sid, g); return g;
  };
  function isReal(r, plat, geo, hid) {
    if (BOT.test(r.ua || "")) { hid.bots++; return false; }
    if (TEST_TAG.test(r.utm_source || "") || TEST_ID.test(r.click_id || "")) { hid.test++; return false; }
    if (TEAM_COUNTRY.test(geo || "")) { hid.team++; return false; }
    if (plat === "other") { hid.direct++; return false; }
    return true;
  }
  function period(since, until, everything) {
    const cache = new Map(), hid = { team: 0, test: 0, direct: 0, bots: 0 };
    const f = (rows, platOf) => everything ? rows : rows.filter((r) => isReal(r, platOf(r), r.geo_country !== undefined ? r.geo_country : geoOf(r.session_id, cache), hid));
    const visits = f(all("SELECT first_seen at, session_id, ua, utm_campaign, utm_source, utm_medium, fbclid, page, referrer, geo_country FROM visits WHERE first_seen >= ? AND first_seen < ?", since, until)
      .filter((r) => everything ? !BOT.test(r.ua || "") : true),
      (r) => platformOf(r.utm_source, classifySource(r), r.fbclid));
    const bySource = (r) => platformOf(r.utm_source, r.source || "", "");
    const drafts = f(all("SELECT created_at at, session_id, click_id, vertical, completed, utm_source, utm_campaign, utm_content, ua, source FROM ins_lead_drafts WHERE created_at >= ? AND created_at < ?", since, until), bySource);
    const leads = f(all("SELECT created_at at, vertical, state, utm_source, utm_campaign, utm_content, session_id, click_id, ua, source, capi_status FROM ins_leads WHERE created_at >= ? AND created_at < ?", since, until), bySource);
    const oclicks = has("ins_offer_clicks")
      ? f(all("SELECT created_at at, offer_id, vertical, session_id, click_id, utm_source, utm_campaign, utm_content, ua, source FROM ins_offer_clicks WHERE created_at >= ? AND created_at < ?", since, until), bySource) : [];
    const direct = has("clickouts")
      ? f(all("SELECT created_at at, session_id, click_id, utm_source, utm_medium, utm_campaign, utm_content, fbclid, ua FROM clickouts WHERE outcome = 'sent' AND created_at >= ? AND created_at < ?", since, until),
        (r) => platformOf(r.utm_source, classifySource(r), r.fbclid)) : [];
    const clicks = oclicks.concat(direct.map((r) => ({ ...r, offer_id: "_direct", vertical: "auto-insurance" })));
    const clickers = new Set(clicks.map((r) => r.session_id).filter(Boolean)).size || clicks.length;
    return { visits, drafts, leads, clicks, clickers, hidden: hid };
  }

  function build(spec, everything = false) {
    const now = Date.now();
    const R = typeof spec === "object" && spec ? spec : resolveRange(new URLSearchParams({ days: String(spec || 7) }), now);
    const days = R.days, iso = (t) => new Date(t).toISOString();
    const since = iso(R.since), until = iso(R.until), prevSince = iso(R.prevSince), prevUntil = iso(R.prevUntil);
    const cur = period(since, until, everything), prev = period(prevSince, prevUntil, everything);

    /* Empty reports (no click id, no network id, no payout: a postback link opened by hand) never count.
       Completed form fills = forms people finished on the PARTNER's site, as the network reports them back through
       the conversion postback (approved or pending; rejected don't count). This is what we get attributed and paid on,
       so it is the headline number. Counted by when the network reported it. In the Real-traffic view a fill whose
       click was ours but not real traffic (team, test, bot, direct) is left out; one with no or unknown click id stays. */
    /* fills are read from the earlier of the previous period and the 14-day trend start, so the trend can show sales per day */
    const qStart = new Date(Math.min(R.prevSince, Math.min(R.until, now) - Math.max(days, 14) * 86400000)).toISOString();
    const fillsIn = (() => {
      if (!has("ins_conversions")) return () => ({ n: 0, payout: 0, byLink: {} });
      const rows = all("SELECT at, click_id, payout, raw, status FROM ins_conversions WHERE status <> 'rejected' AND at >= ? AND at < ? AND NOT (COALESCE(click_id, '') = '' AND COALESCE(network_click_id, '') = '' AND COALESCE(payout, 0) = 0)", qStart, until);
      const drop = new Set();
      const ids = [...new Set(rows.map((r) => r.click_id).filter(Boolean))];
      if (!everything && ids.length) {
        const ph = ids.map(() => "?").join(",");
        const known = new Set([
          ...(has("ins_offer_clicks") ? all(`SELECT click_id FROM ins_offer_clicks WHERE click_id IN (${ph})`, ...ids) : []),
          ...(has("clickouts") ? all(`SELECT click_id FROM clickouts WHERE click_id IN (${ph})`, ...ids) : []),
        ].map((r) => r.click_id));
        const real = new Set(period("1970-01-01T00:00:00.000Z", until, false).clicks.map((c) => c.click_id));
        for (const id of known) if (!real.has(id)) drop.add(id);
      }
      // which Spunkstats shortlink: utm_content a / b reported by Spunkstats, else the link our click went out on
      const clickLink = {};
      if (ids.length && has("ins_offer_clicks")) for (const r of all(`SELECT click_id, partner_link FROM ins_offer_clicks WHERE click_id IN (${ids.map(() => "?").join(",")})`, ...ids)) clickLink[r.click_id] = r.partner_link;
      const linkOf = (x) => { let uc = ""; try { uc = String(JSON.parse(x.raw || "{}").utm_content || "").toLowerCase(); } catch {}
        return uc === "a" || uc === "b" || uc === "c1" ? uc : clickLink[x.click_id] || "?"; };   // c1 = /compare-car-rates (offers.js PAGE_TAG)
      const fn = (s, u) => {
        const r = rows.filter((x) => x.at >= s && x.at < u && !drop.has(x.click_id));
        const byLink = {};
        for (const x of r) { const l = linkOf(x); (byLink[l] = byLink[l] || { n: 0, payout: 0 }).n++; byLink[l].payout += Number(x.payout || 0); }
        return { n: r.length, payout: Math.round(r.reduce((t, x) => t + Number(x.payout || 0), 0) * 100) / 100, byLink };
      };
      /* each form fill in the window, newest first, the same ones the counts use (owner, 2026-11-23: "I got another sale,
         where did it come from? this part looks confusing, add date and time"): when, which Spunkstats link, and whether
         it came through a tap on our page (then: page, age, platform, Meta campaign and ad ids, state) or straight to the link */
      fn.byDay = (s, u) => { const m = {}; for (const x of rows) if (x.at >= s && x.at < u && !drop.has(x.click_id)) { const d = dayKey(x.at); (m[d] = m[d] || { n: 0, payout: 0 }).n++; m[d].payout += Number(x.payout || 0); } return m; };
      fn.list = (s, u) => {
        const r = rows.filter((x) => x.at >= s && x.at < u && !drop.has(x.click_id)).sort((a, b) => String(b.at).localeCompare(String(a.at)));
        const ids = [...new Set(r.map((x) => x.click_id).filter(Boolean))];
        const info = {};
        if (ids.length && has("ins_offer_clicks")) for (const c of all(`SELECT c.click_id, c.created_at, c.detail, c.utm_source, c.utm_campaign, c.utm_content, c.landing, c.partner_link, v.geo_region, v.geo_country, v.device, v.page
            FROM ins_offer_clicks c LEFT JOIN visits v ON v.session_id = c.session_id AND c.session_id <> '' WHERE c.click_id IN (${ids.map(() => "?").join(",")})`, ...ids)) info[c.click_id] = c;
        return r.slice(0, 50).map((x) => {
          let raw = {}; try { raw = JSON.parse(x.raw || "{}"); } catch {}
          const c = info[x.click_id] || null;
          const plat = c ? platformOf(c.utm_source, c.detail === "whatsapp" ? "whatsapp" : "", "") : "";
          return { at: x.at, link: linkOf(x), payout: Number(x.payout || 0), status: x.status || "", clickedAt: c ? c.created_at : (raw.click_date ? raw.click_date + " ET" : ""),
            viaPage: !!c, page: c ? (c.landing || (c.detail === "whatsapp" ? "/your-quotes" : String(c.page || "/compare-auto-insurance").split("?")[0])) : "",
            age: c && /^age /.test(c.detail || "") ? c.detail.slice(4) : "", platform: c ? ((PLATFORMS.find((p) => p[0] === plat) || [, plat])[1] || "") : "",
            campaignId: c ? String(c.utm_campaign || "") : "", adId: c ? String(c.utm_content || "") : "",
            where: c ? [c.geo_region, c.geo_country].filter(Boolean).join(", ") : (raw.cc || ""), device: c ? (c.device || "") : "" };
        });
      };
      return fn;
    })();
    const fCur = fillsIn(since, until), fPrev = fillsIn(prevSince, prevUntil);

    const kpi = (p) => ({
      formFills: (p === cur ? fCur : fPrev).n, fillPayout: (p === cur ? fCur : fPrev).payout,
      visitors: p.visits.length, started: p.drafts.length, leads: p.leads.length,
      clicks: p.clicks.length, clickers: p.clickers,
      // completed forms Meta's Conversions API accepted (server-side Lead), and ones it refused
      metaSent: p.leads.filter((r) => r.capi_status === "sent").length,
      metaFailed: p.leads.filter((r) => r.capi_status === "failed").length,
    });
    const k = kpi(cur), kp = kpi(prev);
    const rates = {
      startRate: pct(k.started, k.visitors), finishRate: pct(k.leads, k.started),
      leadRate: pct(k.leads, k.visitors), clickRate: pct(Math.min(k.clickers, k.leads || k.clickers), k.leads),
      clicksPerLead: k.leads ? Math.round((k.clicks / k.leads) * 100) / 100 : null,
      fillRate: pct(k.formFills, k.clicks),   // partner form fills per partner click
    };

    // daily series (Eastern days), at least the last 14 days so the 1-day view still has a trend
    const seriesDays = Math.max(days, 14);
    const sEnd = Math.min(R.until, now) - 1;
    const sSince = new Date(sEnd - seriesDays * 86400000 + 1).toISOString();
    const s = days >= 14 ? cur : period(sSince, until, everything);
    const keys = [];
    for (let i = seriesDays - 1; i >= 0; i--) keys.push(dayKey(new Date(sEnd - i * 86400000).toISOString()));
    const uniq = [...new Set(keys)];
    const bucket = (rows) => { const m = {}; for (const r of rows) { const d = dayKey(r.at); m[d] = (m[d] || 0) + 1; } return m; };
    const bv = bucket(s.visits), bl = bucket(s.leads), bc = bucket(s.clicks), bs = bucket(s.drafts);
    const bf = fillsIn.byDay ? fillsIn.byDay(days >= 14 ? since : sSince, until) : {};
    const series = uniq.map((d) => ({ day: d, visitors: bv[d] || 0, started: bs[d] || 0, leads: bl[d] || 0, clicks: bc[d] || 0,
      fills: (bf[d] || {}).n || 0, payout: Math.round(((bf[d] || {}).payout || 0) * 100) / 100 }));

    // partner offers
    const offerMap = {};
    for (const c of cur.clicks) {
      const id = c.offer_id || "?";
      const key = (c.vertical || "") + ":" + id;
      const name = id === "_direct" ? "Single offer link (/go)" : (OFFER[key] || OFFER[id] || id);
      const o = offerMap[key] || (offerMap[key] = { id, name, vertical: VLABEL[c.vertical] || c.vertical || "", clicks: 0, prev: 0 });
      o.clicks++;
    }
    for (const c of prev.clicks) { const key = (c.vertical || "") + ":" + (c.offer_id || "?"); if (offerMap[key]) offerMap[key].prev++; }
    const offers = Object.values(offerMap).sort((a, b) => b.clicks - a.clicks).slice(0, 8)
      .map((o) => ({ ...o, share: pct(o.clicks, cur.clicks.length) }));

    // ad campaigns / creatives (utm_campaign + utm_content), leads first
    const camp = {};
    const ck = (r) => (r.utm_campaign || "") + "\u0001" + (r.utm_content || "");
    const touch = (r) => camp[ck(r)] || (camp[ck(r)] = { campaign: r.utm_campaign || "", creative: r.utm_content || "", visitors: 0, started: 0, leads: 0, clicks: 0 });
    for (const r of cur.visits) if (r.utm_campaign) touch({ utm_campaign: r.utm_campaign }).visitors++;
    for (const r of cur.drafts) touch(r).started++;
    for (const r of cur.leads) touch(r).leads++;
    for (const r of cur.clicks) touch(r).clicks++;
    const campaigns = Object.values(camp).filter((c) => c.leads || c.clicks || c.started)
      .sort((a, b) => b.leads - a.leads || b.clicks - a.clicks || b.started - a.started).slice(0, 8);

    // states
    const st = {};
    for (const r of cur.leads) if (r.state) st[String(r.state).toUpperCase()] = (st[String(r.state).toUpperCase()] || 0) + 1;
    const states = Object.entries(st).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([state, leads]) => ({ state, leads }));

    // industries (verticals) side by side
    const vert = {};
    const vt = (v) => vert[v || "auto-insurance"] || (vert[v || "auto-insurance"] = { key: v || "auto-insurance", label: VLABEL[v || "auto-insurance"] || v, started: 0, leads: 0, clicks: 0 });
    for (const r of cur.drafts) vt(r.vertical).started++;
    for (const r of cur.leads) vt(r.vertical).leads++;
    for (const r of cur.clicks) vt(r.vertical).clicks++;
    const verticals = Object.values(vert).sort((a, b) => b.leads - a.leads || b.clicks - a.clicks);

    // live activity: newest events, names masked
    const act = [];
    for (const r of all(`SELECT created_at, first_name, last_name, state, vertical, utm_content FROM ins_leads ORDER BY created_at DESC LIMIT 12`))
      act.push({ at: r.created_at, kind: "lead", who: mask(r.first_name, r.last_name), state: r.state || "", vertical: VLABEL[r.vertical] || "Auto insurance", creative: r.utm_content || "" });
    for (const r of all(`SELECT created_at, vertical, last_step, steps_done, first_name FROM ins_lead_drafts WHERE completed = 0 ORDER BY created_at DESC LIMIT 12`))
      act.push({ at: r.created_at, kind: "started", who: mask(r.first_name, ""), vertical: VLABEL[r.vertical] || "Auto insurance", step: r.last_step || "", steps: r.steps_done || 0 });
    if (has("ins_offer_clicks")) for (const r of all(`SELECT created_at, offer_id, vertical FROM ins_offer_clicks ORDER BY created_at DESC LIMIT 12`))
      act.push({ at: r.created_at, kind: "click", offer: OFFER[(r.vertical || "") + ":" + r.offer_id] || OFFER[r.offer_id] || r.offer_id, vertical: VLABEL[r.vertical] || "" });
    act.sort((a, b) => String(b.at).localeCompare(String(a.at)));

    // setup + compliance checklist
    const pixelId = String((config.capi && config.capi.pixelId) || "").trim();
    const capiToken = String((config.capi && config.capi.token) || "").trim();
    const lastCapiError = one("SELECT capi_error e FROM ins_leads WHERE capi_status = 'failed' AND created_at >= ? ORDER BY created_at DESC LIMIT 1", since).e || "";
    const openRequests = one("SELECT COUNT(*) n FROM ins_privacy_requests WHERE status IS NULL OR status = 'received'").n || 0;
    const followUps = one(`SELECT COUNT(*) n FROM ins_lead_drafts WHERE completed = 0 AND email <> '' AND updated_at >= ?`, new Date(now - 7 * 86400000).toISOString()).n || 0;
    const nowVisiting = all("SELECT ua FROM visits WHERE last_seen >= ?", new Date(now - 5 * 60000).toISOString()).filter((r) => !BOT.test(r.ua || "")).length;
    const setup = [
      { key: "offers", ok: activeOffers > 0, label: "Partner offers live", detail: activeOffers + " active across " + Object.values(VERTICALS).filter((v) => !v.hidden).length + " industries" + (pausedOffers ? " · " + pausedOffers + " paused" : "") },
      { key: "pixel", ok: !!pixelId, label: "Meta pixel", detail: pixelId ? "set" : "not set: Meta can't see visits or leads" },
      { key: "capi", ok: !!capiToken && !k.metaFailed, label: "Meta Conversions API",
        detail: !capiToken ? "not set: leads aren't sent server-side"
          : k.metaFailed ? k.metaFailed + " lead" + (k.metaFailed === 1 ? "" : "s") + " refused by Meta: " + (lastCapiError || "see server log")
          : "set: " + k.metaSent + " of " + k.leads + " leads sent to Meta in this period" },
      { key: "gemini", ok: !!getSetting("gemini_api_key"), label: "Gemini key (creative predictor)", detail: getSetting("gemini_api_key") ? "saved" : "not saved", link: "/admin#gemini" },
      { key: "jev", ok: !!getSetting("jev_api_key"), label: "Jev key (creative predictor)", detail: getSetting("jev_api_key") ? "saved" : "not saved", link: "/admin#jev" },
      { key: "privacy", ok: openRequests === 0, label: "Privacy / Do Not Call requests", detail: openRequests ? openRequests + " waiting for action" : "none waiting", link: "/admin/leads" },
    ];

    // landing pages: visitors -> partner clicks, by where they came from, and what Meta received server-side
    const landing = (() => {
      const paths = LANDING.map((l) => l.path);
      const vall = all(`SELECT session_id, page, ua, utm_source, utm_medium, fbclid, referrer, geo_country FROM visits WHERE first_seen >= ? AND first_seen < ? AND (${paths.map(() => "page LIKE ?").join(" OR ")})`,
        since, until, ...paths.map((p) => p + "%"));
      const call = has("ins_offer_clicks") ? all(`SELECT c.created_at, c.click_id, c.detail, c.utm_source, c.utm_campaign, c.source, c.capi_status, c.ua, c.partner_link, c.landing, v.geo_country, v.geo_region, v.device
        FROM ins_offer_clicks c LEFT JOIN visits v ON v.session_id = c.session_id AND c.session_id <> ''
        WHERE c.created_at >= ? AND c.created_at < ? AND (c.detail LIKE 'age %' OR c.detail = 'whatsapp')`, since, until) : [];
      // conversions the network reported back (postback), keyed by our click id; approved/pending count, rejected don't
      const conv = {};
      if (has("ins_conversions")) for (const c of all("SELECT click_id, status, payout FROM ins_conversions WHERE click_id <> '' AND status <> 'rejected'"))
        (conv[c.click_id] = conv[c.click_id] || { n: 0, payout: 0, status: c.status }).n++, conv[c.click_id].payout += Number(c.payout || 0);
      const hidden = { team: 0, test: 0, direct: 0, bots: 0 };
      // keep only Meta / WhatsApp traffic; count what is left out and why
      const keep = (r, plat) => {
        if (BOT.test(r.ua || "")) { hidden.bots++; return false; }
        if (TEST_TAG.test(r.utm_source || "") || TEST_ID.test(r.click_id || "")) { hidden.test++; return false; }
        if (TEAM_COUNTRY.test(r.geo_country || "")) { hidden.team++; return false; }
        if (plat === "other") { hidden.direct++; return false; }
        return true;
      };
      const src = {}; for (const [key, label] of PLATFORMS) src[key] = { key, label, visitors: 0, clicks: 0, conversions: 0, payout: 0 };
      const pages = LANDING.map((l) => ({ path: l.path, label: l.label, visitors: 0, clicks: 0, metaSent: 0, metaFailed: 0, conversions: 0, payout: 0 }));
      const vrows = [], crows = [];
      for (const r of vall) {
        const plat = platformOf(r.utm_source, classifySource({ ...r, page: r.page }), r.fbclid);
        if (!keep(r, plat)) continue;
        vrows.push(r); src[plat].visitors++;
        const pg = pages.find((p) => String(r.page || "").startsWith(p.path)); if (pg) pg.visitors++;
      }
      const hiddenVisits = { ...hidden }; for (const k in hidden) hidden[k] = 0;
      for (const r of call) {
        const plat = platformOf(r.utm_source, r.source || (r.detail === "whatsapp" ? "whatsapp" : ""), "");
        if (!keep(r, plat)) continue;
        const cv = conv[r.click_id];
        crows.push({ ...r, plat, cv }); src[plat].clicks++;
        if (cv) { src[plat].conversions += cv.n; src[plat].payout += cv.payout; }
        const pg = pages[LANDING.findIndex((l) => l.isClick(r.detail, r.landing))];
        if (pg) { pg.clicks++; if (r.capi_status === "sent") pg.metaSent++; if (r.capi_status === "failed") pg.metaFailed++; if (cv) { pg.conversions += cv.n; pg.payout += cv.payout; } }
      }
      for (const p of pages) p.rate = pct(p.clicks, p.visitors);
      const sources = Object.values(src).filter((x) => x.visitors || x.clicks).map((x) => ({ ...x, payout: Math.round(x.payout * 100) / 100, rate: pct(x.clicks, x.visitors) }));
      const clicks = crows.length;
      const conversions = crows.reduce((n, r) => n + (r.cv ? r.cv.n : 0), 0), payout = crows.reduce((n, r) => n + (r.cv ? r.cv.payout : 0), 0);
      // conversions in this window the network couldn't tie to one of our clicks (no s1 sent back), and everything ever received
      const convAll = has("ins_conversions") ? one("SELECT COUNT(*) n, SUM(status <> 'rejected') ok, SUM(CASE WHEN status <> 'rejected' THEN payout ELSE 0 END) p, MAX(at) last FROM ins_conversions WHERE NOT (COALESCE(click_id, '') = '' AND COALESCE(network_click_id, '') = '' AND COALESCE(payout, 0) = 0)") : {};
      const convUnmatched = has("ins_conversions") ? one("SELECT COUNT(*) n, SUM(payout) p FROM ins_conversions WHERE at >= ? AND at < ? AND click_id = '' AND status <> 'rejected' AND NOT (COALESCE(click_id, '') = '' AND COALESCE(network_click_id, '') = '' AND COALESCE(payout, 0) = 0)", since, until) : {};
      return { pages, sources, visitors: vrows.length, clicks, rate: pct(clicks, vrows.length), conversions, payout: Math.round(payout * 100) / 100,
        postback: { everReceived: convAll.n || 0, lastAt: convAll.last || "", unmatched: convUnmatched.n || 0, unmatchedPayout: Math.round((convUnmatched.p || 0) * 100) / 100 },
        metaSent: crows.filter((r) => r.capi_status === "sent").length, metaFailed: crows.filter((r) => r.capi_status === "failed").length,
        metaUntracked: crows.filter((r) => !r.capi_status).length,
        hidden: { visits: hiddenVisits, clicks: hidden },
        // each real click, newest first: when, which page, which platform, the age picked, where, sent to Meta?
        recent: crows.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 25).map((r) => ({
          at: r.created_at, page: r.landing || (r.detail === "whatsapp" ? "/your-quotes" : "/compare-auto-insurance"),
          platform: (PLATFORMS.find((x) => x[0] === r.plat) || [, r.plat])[1], age: /^age /.test(r.detail || "") ? r.detail.slice(4) : "",
          campaign: r.utm_campaign || "", where: [r.geo_region, r.geo_country].filter(Boolean).join(", "),
          device: r.device || (/Mobile|Android|iPhone/i.test(r.ua || "") ? "mobile" : "desktop"), meta: r.capi_status || "", link: r.partner_link || "",
          converted: r.cv ? { n: r.cv.n, payout: Math.round(r.cv.payout * 100) / 100, status: r.cv.status } : null })),
        untagged: (src.meta_unknown.visitors + src.meta_unknown.clicks) > 0,
        // per Spunkstats shortlink: a = Facebook / Meta ads, b = WhatsApp (clicks before 2026-11-20 all went out on a)
        // the links in use now: the one saved from the Partner link card (offers.js partner_link), else the built-in one
        links: (() => {
          let sv = null; try { sv = JSON.parse(getSetting("partner_link") || "null"); } catch {}
          const bi = ((VERTICALS["auto-insurance"] || {}).offers || []).find((o) => o.id === "fastinsurerates") || {};
          const short = (u) => String(u || "").replace(/^https:\/\//, "");
          const la = sv && sv.a ? sv.a : bi.url, lb = sv && sv.a ? (sv.b || sv.a) : bi.urlWhatsapp;
          let pg = null; try { pg = JSON.parse(getSetting("partner_link:page-ccr") || "null"); } catch {}
          return [["a", "Facebook / Meta ads", short(la)], ["b", "WhatsApp", short(lb)],
            ["c1", "/compare-car-rates (utm_content c1)", short(pg && pg.a ? pg.a : la)]];
        })().map(([k, label, url]) => {
          const cl = crows.filter((r) => (r.partner_link || "a") === k).length, f = (fCur.byLink || {})[k] || { n: 0, payout: 0 };
          return { link: k, label, url, clicks: cl, fills: f.n, payout: Math.round(f.payout * 100) / 100, fillRate: pct(f.n, cl) };
        }),
        linksUnknown: ((fCur.byLink || {})["?"] || { n: 0 }).n,
        fills: fillsIn.list ? fillsIn.list(since, until) : [] };
    })();

    /* WhatsApp CRM funnel (wacrm.js, owner 2026-11-29): sends -> failed / delivered -> read -> replied from the CRM,
       then what those people did here: WhatsApp visitors and partner clicks (landing panel) and sales on the
       WhatsApp shortlink b. Real traffic = US (+1) contacts only, as Home leaves India out. */
    let whatsapp = null;
    if (wacrm) try {
      const s = wacrm.summary(since, until, !everything);
      if (s) {
        const w = (landing.sources || []).find((x) => x.key === "whatsapp") || {}, lb = (landing.links || []).find((l) => l.link === "b") || {};
        whatsapp = { ...s, site: { visitors: w.visitors || 0, clicks: w.clicks || 0, sales: lb.fills || 0, payout: lb.payout || 0 } };
      }
    } catch (e) { whatsapp = { error: e.message }; }

    return {
      landing, whatsapp, realOnly: !everything, hidden: cur.hidden,
      days, since, until, tz: TZ, range: R.range, from: R.from, to: R.to, title: R.title, prevLabel: R.prevLabel, kpi: k, prev: kp, rates, series, offers, campaigns, states, verticals,
      activity: act.slice(0, 15), setup, followUps, nowVisiting,
      totals: { leads: one("SELECT COUNT(*) n FROM ins_leads").n || 0 },
      generatedAt: new Date().toISOString(),
    };
  }

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (method !== "GET" || path !== "/api/admin/home") return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
    const q = new URLSearchParams(url.split("?")[1] || "");
    const everything = q.get("all") === "1";
    try { send(res, 200, build(resolveRange(q, Date.now()), everything), { "Cache-Control": "no-store" }); }
    catch (e) { console.error("[home] build failed:", e.message); send(res, 500, { error: "Couldn't build the home numbers: " + e.message }); }
    return true;
  }
  return { handle, build };
}
