/* ==========================================================================
   AD VERDICTS — "is this ad working?", decided by fixed rules, never by a model.

   Two kinds of ad, two kinds of evidence:

   COMPETITOR ADS (Meta Ad Library scans). Meta publishes no spend, clicks or sales for them, so
   no tool can know their results. What the scans DO show, exactly: where the ad sits in Meta's
   "most impressions" order on each scan day, whether it is still there, how long it has run and
   how many copies are live. The verdict is built only from those, and every verdict carries the
   evidence lines and a confidence that depends on how much history there is.

     GONE          was ranked, then missing from the last 2 scans that read deep enough to see it
     NOT CHECKED   missing from the latest scan, but that scan stopped before its old position
     TOO EARLY     fewer than 3 scans over less than 7 days, and not long-running
     LIKELY WORKING only 1-2 scans, but running 30+ days and in the top 40% now
     WORKING       in the top 40% in >= 70% of scans across >= 7 days, still there now
     GAINING       moved up >= 15 percentile points vs the scan ~7 days earlier
     FADING        moved down >= 15 points, or fell out of the top 40% after being in it
     STEADY        still ranked, none of the above

   OUR OWN ADS (real numbers: our click-outs and leads per ad, plus Meta spend/clicks when the
   ads account is connected). The rate that matters is leads per click. An ad is only called
   SCALE or KILL when a 90% Wilson interval on its rate sits clearly above / below the account
   rate AND it has enough clicks; otherwise it is KEEP TESTING, with how many more clicks it needs.
   ========================================================================== */

export const DAY = 86400000;
export const TOP = 0.4;
export const pctOf = (rank, n) => (n > 1 ? 1 - (rank - 1) / (n - 1) : 1);
const r1 = (x) => Math.round(x * 10) / 10;

/* Ad Library IDs out of anything pasted: links (…?id=123…), or bare numbers of 8+ digits. */
export function parseAdIds(text) {
  const out = [], seen = new Set();
  const s = String(text || "");
  for (const m of s.matchAll(/[?&]id=(\d{6,25})/g)) if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
  for (const m of s.replace(/[?&]id=\d+/g, " ").matchAll(/(?<![\d])(\d{8,25})(?![\d])/g)) if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
  return out.slice(0, 200);
}

/* Parse the Ad Library start date ("1 Sep 2026", "Sep 1, 2026", "2026-09-01"); null if unreadable. */
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
export function parseStart(s) {
  // read as a calendar day in UTC — Date.parse("1 Sep 2026") would use the server's own time zone
  const t = String(s || "").trim().toLowerCase();
  let y, m, d, x;
  if ((x = t.match(/^(\d{4})-(\d{2})-(\d{2})/))) { y = +x[1]; m = +x[2] - 1; d = +x[3]; }
  else if ((x = t.match(/^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})$/))) { d = +x[1]; m = MON[x[2]]; y = +x[3]; }
  else if ((x = t.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/))) { m = MON[x[1]]; d = +x[2]; y = +x[3]; }
  else return null;
  if (m == null || y < 2010 || y > 2100 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, m, d);
  return new Date(ms).getUTCDate() === d ? ms : null;      // rejects 31 Feb
}

/* Clean one scan's ad list: drop rows without a valid Library ID, keep the first copy of a repeated
   ID, and renumber ranks 1..n in the order Meta showed them. Returns the issues found. */
export function cleanScan(ads) {
  const issues = [];
  const list = (Array.isArray(ads) ? ads : []).map((a, i) => ({ a, i, rank: Number(a && a.rank) || i + 1 }));
  list.sort((x, y) => x.rank - y.rank || x.i - y.i);
  const seen = new Set(), out = [];
  let noId = 0, dup = 0;
  for (const { a } of list) {
    const id = String((a && a.id) || "").replace(/\D/g, "");
    if (!/^\d{6,25}$/.test(id)) { noId++; continue; }
    if (seen.has(id)) { dup++; continue; }
    seen.add(id);
    out.push({ ...a, id, rank: out.length + 1 });
  }
  if (noId) issues.push(noId + " row" + (noId > 1 ? "s" : "") + " without a Library ID dropped");
  if (dup) issues.push(dup + " repeated ad" + (dup > 1 ? "s" : "") + " dropped (kept the higher position)");
  return { ads: out, issues };
}

/* ---------- competitor verdict ----------
   scans: every daily scan of the ad's category, oldest first: [{ at, n }]
   points: this ad's appearances: Map(at -> { rank, dup }) or object keyed by at
   liveDays: from the latest appearance (or null) */
export function competitorVerdict({ scans, points, liveDays = null, now = null }) {
  const P = points instanceof Map ? points : new Map(Object.entries(points || {}));
  const S = (scans || []).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const evidence = [];
  const hist = S.map((s) => { const p = P.get(s.at); return { at: s.at, n: s.n, rank: p ? p.rank : null, dup: p ? p.dup : null,
    pct: p ? pctOf(p.rank, s.n) : null, top: p ? p.rank <= Math.ceil(s.n * TOP) : false }; });
  const seen = hist.filter((h) => h.rank != null);
  const MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = (iso) => { const d = new Date(iso); return MN[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear(); };
  if (!seen.length) return { verdict: "NOT SEEN", confidence: "—", evidence: ["Not in any scan of this category yet."], history: hist, stats: {} };
  const first = seen[0], lastSeen = seen[seen.length - 1], latest = hist[hist.length - 1];
  const spanDays = Math.round((Date.parse(lastSeen.at) - Date.parse(first.at)) / DAY);
  const inLatest = latest.rank != null;
  const after = hist.slice(hist.indexOf(lastSeen) + 1);
  const deepAfter = after.filter((h) => h.n >= lastSeen.rank);       // scans that read far enough down to have seen it
  const topShare = seen.length ? hist.filter((h, i) => i >= hist.indexOf(first) && h.top).length / (hist.length - hist.indexOf(first)) : 0;
  const latestMs = Date.parse(latest.at);
  const ref = hist.filter((h) => latestMs - Date.parse(h.at) >= 6 * DAY).pop() || null;   // ~a week earlier
  const move = inLatest && ref ? (latest.pct - (ref.pct ?? 0)) : null;
  const stats = { scans: hist.length, seenIn: seen.length, spanDays, topShare: Math.round(topShare * 100), latestRank: latest.rank, latestOf: latest.n,
    bestRank: Math.min(...seen.map((h) => h.rank)), move: move == null ? null : Math.round(move * 100), liveDays,
    copiesNow: inLatest ? latest.dup : lastSeen.dup, copiesFirst: first.dup };
  const confidence = seen.length >= 7 && spanDays >= 14 ? "High" : seen.length >= 3 && spanDays >= 7 ? "Medium" : "Low";

  evidence.push("Seen in " + seen.length + " of " + hist.length + " scan" + (hist.length > 1 ? "s" : "") + " since " + day(first.at) + (spanDays ? " (" + spanDays + " days tracked)" : ""));
  if (inLatest) evidence.push("Latest scan " + day(latest.at) + ": #" + latest.rank + " of " + latest.n + (latest.top ? " — in the top 40%" : " — below the top 40%"));
  else evidence.push("Missing from the latest scan " + day(latest.at) + " (last seen " + day(lastSeen.at) + " at #" + lastSeen.rank + " of " + lastSeen.n + ")");
  if (seen.length > 1) evidence.push("In the top 40% in " + stats.topShare + "% of scans since first seen; best position #" + stats.bestRank);
  if (move != null) evidence.push((Math.round(move * 100) === 0 ? "No change in position" : (move > 0 ? "Up " : "Down ") + Math.abs(Math.round(move * 100)) + " percentile points") + " since " + day(ref.at) + (ref.rank != null ? " (#" + ref.rank + " of " + ref.n + " then)" : " (not ranked then)"));
  if (liveDays != null) evidence.push("Running " + liveDays + " days");
  if (stats.copiesFirst != null && stats.copiesNow != null && stats.copiesNow !== stats.copiesFirst) evidence.push("Copies live: " + stats.copiesFirst + " → " + stats.copiesNow);
  else if (stats.copiesNow > 1) evidence.push(stats.copiesNow + " copies live");

  let verdict;
  if (!inLatest) {
    if (deepAfter.length >= 2) verdict = "GONE";
    else if (deepAfter.length === 1) { verdict = "NOT CHECKED"; evidence.push("Missing once; one more scan confirms whether it stopped."); }
    else { verdict = "NOT CHECKED"; evidence.push("The latest scan read only " + latest.n + " ads, fewer than its last position — scan deeper to check it."); }
  } else if (seen.length < 3 && spanDays < 7) {
    verdict = liveDays != null && liveDays >= 30 && latest.top ? "LIKELY WORKING" : "TOO EARLY";
    evidence.push(verdict === "TOO EARLY" ? "Needs 3+ scans over 7+ days before Ferum calls it." : "Long-running and highly placed, but only " + seen.length + " scan" + (seen.length > 1 ? "s" : "") + " so far.");
  } else if (move != null && move >= 0.15) verdict = "GAINING";
  else if ((move != null && move <= -0.15) || (!latest.top && seen.some((h) => h.top))) verdict = "FADING";
  else if (topShare >= 0.7 && spanDays >= 7) verdict = "WORKING";
  else verdict = "STEADY";
  return { verdict, confidence: verdict === "TOO EARLY" || verdict === "NOT CHECKED" ? "—" : verdict === "LIKELY WORKING" ? "Low" : confidence, evidence, history: hist, stats };
}

/* ---------- own-ad verdict (real numbers) ---------- */
export function wilson(k, n, z = 1.645) {           // 90% two-sided
  if (!n) return [0, 1];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}
/* rows: [{ key, clicks, leads, spend? }] — clicks = Meta link clicks when connected, else our click-outs.
   minClicks: no SCALE/KILL below this many clicks. */
export function ownVerdicts(rows, { minClicks = 100, currency = "$", unit = "visits", win = "conversions" } = {}) {
  const R = (rows || []).filter((r) => r && r.key);
  const tc = R.reduce((t, r) => t + (r.clicks || 0), 0), tl = R.reduce((t, r) => t + (r.leads || 0), 0);
  const base = tc ? tl / tc : 0;
  const ts = R.reduce((t, r) => t + (r.spend || 0), 0);
  return { account: { clicks: tc, leads: tl, rate: base, spend: ts, cpl: tl && ts ? ts / tl : null }, ads: R.map((r) => {
    const n = r.clicks || 0, k = r.leads || 0, [lo, hi] = wilson(k, n);
    const ev = [];
    ev.push(n + " " + unit + " → " + k + " " + win + (n ? " (" + r1(k / n * 100) + "%, 90% range " + r1(lo * 100) + "–" + r1(hi * 100) + "%)" : ""));
    if (base) ev.push("Average across all your ads: " + r1(base * 100) + "% of " + unit + " become " + win);
    if (r.spend) ev.push("Spend " + currency + Math.round(r.spend).toLocaleString("en-US") + (k ? " → " + currency + r1(r.spend / k) + " per conversion" : " with no conversions yet"));
    let verdict;
    if (!base && !k) verdict = "NO DATA";
    else if (n < minClicks) { verdict = "KEEP TESTING"; ev.push("Needs " + (minClicks - n) + " more " + unit + " before a call is safe (minimum " + minClicks + ")."); }
    else if (lo > base * 1.2) { verdict = "SCALE"; ev.push("Even the low end of its range beats the average by 20%+."); }
    else if (hi < base * 0.7) { verdict = "KILL"; ev.push("Even the high end of its range is 30%+ below the average."); }
    else if (k / n < base) { verdict = "ITERATE"; ev.push("Below average, but not clearly enough to kill — change the hook or offer and retest."); }
    else { verdict = "KEEP"; ev.push("At or above average, not yet clearly better."); }
    return { ...r, rate: n ? k / n : null, low: lo, high: hi, cpl: r.spend && k ? r.spend / k : null, verdict, evidence: ev };
  }).sort((a, b) => (b.clicks || 0) - (a.clicks || 0)) };
}
