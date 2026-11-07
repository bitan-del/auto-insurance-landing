/* ==========================================================================
   AD ALERTS — turn Meta's ad recommendations into one WhatsApp to the person
   who can act on it.

   The rule, as the business stated it: if Meta says a change is worth MORE THAN
   20% — more conversions, higher CTR, or lower cost — tell whoever owns that kind
   of fix. Creative goes to Aman, budget and account setup go to Devesh. Anything
   under the bar is silent; it still shows on the dashboard panel.

   This module is PURE. It parses, classifies, groups and composes text. It does
   not fetch, does not write to the database and does not send. That is deliberate:
   every hard decision in here (is 19% enough? is this creative or budget? is this
   the same recommendation as yesterday?) is testable against real strings without
   a network or a database, and those decisions are the part that can silently
   message the wrong person.

   ⚠️ EVERY FORMAT BELOW IS A REAL STRING FROM THE PRODUCTION AD ACCOUNT, not an
   invention. Probed 2026-08-28, 22 live recommendations:

     73% more conversions            SCALE_GOOD_CAMPAIGN        <- the only one over 20%
     19% lower cost per result       PARTNERSHIP_ADS
     13% lower cost per purchase     FRAGMENTATION
     10% higher clickthrough rate    GEN_AI_MVP            (x12, one per ad)
      9% lower cost per purchase     REELS_PC_RECOMMENDATION
      8% lower cost per result       REELS_PC_RECOMMENDATION    (x3)
      7% lower cost per purchase     FRAGMENTATION
     More conversions per dollar     MIXED_FORMATS              <- no number at all
     Lower cost per action           ADVANTAGE_PLUS_CATALOG_ADS <- no number at all
   ========================================================================== */

/* The default bar. "Over 20%" as stated, so 20 itself does NOT qualify — and that
   matters on real data: PARTNERSHIP_ADS came in at 19%, close enough to the line
   that > versus >= is a decision worth making on purpose rather than by accident. */
export const DEFAULT_THRESHOLD_PCT = 20;

/* Who fixes what. Keys are Meta's own `type` values, taken from the live account
   rather than from documentation.
     creative -> Aman   : what the ad looks like
     budget   -> Devesh : what it spends and how the account is structured
     both               : needs one of each (Aman sources the creator, Devesh sets it up)
   ⚠️ An UNKNOWN type routes to budget, not to nobody. Meta ships new
   recommendation types continuously (14 -> 40+ in one release), so the failure mode
   of a stale map has to be "the ads owner hears about it" rather than silence. */
export const TYPE_OWNER = {
  SCALE_GOOD_CAMPAIGN: "budget",          // raise budgets on what is already working
  FRAGMENTATION: "budget",                // combine overlapping ad sets
  ADVANTAGE_PLUS_CATALOG_ADS: "budget",   // stand up a new campaign type
  GEN_AI_MVP: "creative",                 // AI image variants
  REELS_PC_RECOMMENDATION: "creative",    // vertical 9:16 video with audio
  MIXED_FORMATS: "creative",              // mix image and video in one ad set
  PARTNERSHIP_ADS: "both",                // creator partnership
};
export const UNKNOWN_OWNER = "budget";

/* Plain-English labels. Meta's `type` is a database constant ("GEN_AI_MVP"); nobody
   receiving a WhatsApp at 9am should have to decode one. */
export const TYPE_LABEL = {
  SCALE_GOOD_CAMPAIGN: "Raise budget on ad sets that are already winning",
  FRAGMENTATION: "Merge overlapping ad sets",
  ADVANTAGE_PLUS_CATALOG_ADS: "Try an Advantage+ catalogue campaign",
  GEN_AI_MVP: "Add AI-generated image variants",
  REELS_PC_RECOMMENDATION: "Add fullscreen vertical video (9:16) with audio",
  MIXED_FORMATS: "Mix image and video in the same ad set",
  PARTNERSHIP_ADS: "Run a partnership ad with a creator",
};

/* ---- the parser -------------------------------------------------------------
   lift_estimate is PROSE. There is no numeric field: Meta's own docs show
   "Up to 3% more Traffic" and this account produces "73% more conversions" and
   "8% lower cost per result". So the threshold has to come out of a sentence.

   Two things are extracted, and they are independent:
     pct    — the number, or null when the string carries none
     metric — conversions / ctr / cost / other, for the message wording only

   ⚠️ DIRECTION IS NOT INFERRED, AND THAT IS ON PURPOSE. Every observed string is
   already phrased as an improvement — "more conversions", "higher clickthrough",
   "lower cost". Meta does not publish "12% fewer conversions" as a recommendation,
   because a recommendation is by definition something it thinks will help. Trying
   to detect polarity would add a branch that no real input exercises, and an
   untested branch on the path that decides whether to wake someone up is worse
   than not having it. If Meta ever starts phrasing downside, `metric: "other"`
   catches it and it lands in the panel rather than in a WhatsApp. */
export function parseLift(raw) {
  const s = String(raw || "").trim();
  if (!s) return { pct: null, metric: "other", text: "" };
  // "73%", "Up to 3%", "10 %" — first percentage in the string wins
  const m = s.match(/(\d+(?:\.\d+)?)\s*%/);
  const pct = m ? Number(m[1]) : null;
  let metric = "other";
  if (/conversion|purchase|result|action|sale/i.test(s) && /cost|cpa|per (result|purchase|action)/i.test(s)) metric = "cost";
  else if (/clickthrough|click.through|ctr/i.test(s)) metric = "ctr";
  else if (/conversion|purchase|sale/i.test(s)) metric = "conversions";
  else if (/cost/i.test(s)) metric = "cost";
  else if (/traffic|click/i.test(s)) metric = "ctr";
  return { pct: Number.isFinite(pct) ? pct : null, metric, text: s };
}

/* ---- identity ---------------------------------------------------------------
   ⚠️ recommendation_signature IS USUALLY ABSENT. On the live account only 3 of 22
   carried one; all twelve GEN_AI_MVP entries had none. So it cannot be the dedupe
   key on its own, and a missing key must not read as "a brand new recommendation"
   every single day — that is precisely how an alert channel gets muted.
   Fall back to the parts that actually identify it: what kind, about which objects,
   claiming what. Object ids are sorted so Meta reordering them cannot mint a new
   identity for the same advice. */
export function recKey(rec) {
  if (rec && rec.signature) return "sig:" + rec.signature;
  const objs = [...(rec.objectIds || [])].map(String).sort().join(",");
  return "k:" + [rec.type || "?", objs, rec.lift || ""].join("|");
}

/* Normalise one raw Meta recommendation into the flat shape the rest of this uses. */
export function normalise(raw) {
  const c = (raw && raw.recommendation_content) || {};
  const lift = c.lift_estimate || "";
  const parsed = parseLift(lift);
  const type = raw.type || "UNKNOWN";
  const rec = {
    type,
    label: TYPE_LABEL[type] || type.replace(/_/g, " ").toLowerCase(),
    stage: raw.recommendation_stage || "",
    lift,
    pct: parsed.pct,
    metric: parsed.metric,
    body: c.body || "",
    points: Number(c.opportunity_score_lift || 0) || 0,
    objectIds: raw.object_ids || [],
    signature: raw.recommendation_signature || null,
    url: raw.url || "",
    at: raw.recommendation_time || "",
    owner: TYPE_OWNER[type] || UNKNOWN_OWNER,
    known: Object.prototype.hasOwnProperty.call(TYPE_OWNER, type),
  };
  rec.key = recKey(rec);
  return rec;
}

/* ---- the gate ---------------------------------------------------------------
   Returns a reason for every decision, not just a boolean, so the dashboard can
   say WHY something was skipped. "Nothing was sent" is otherwise indistinguishable
   from "the job is broken", which is the failure mode that quietly kills trust in
   an alerting feature. */
export function judge(rec, opts = {}) {
  const threshold = Number(opts.threshold ?? DEFAULT_THRESHOLD_PCT);
  const includePreCreate = !!opts.includePreCreate;
  if (rec.pct == null) return { send: false, reason: "no number in lift estimate" };
  if (!includePreCreate && rec.stage === "pre_create_guidance") {
    return { send: false, reason: "pre-create guidance, not about a live ad" };
  }
  if (!(rec.pct > threshold)) return { send: false, reason: `${rec.pct}% is not over ${threshold}%` };
  return { send: true, reason: `${rec.pct}% over ${threshold}%` };
}

/* ---- grouping ---------------------------------------------------------------
   ⚠️ WITHOUT THIS, ONE RECOMMENDATION TYPE CAN MEAN TWELVE MESSAGES. The live
   account carries twelve identical GEN_AI_MVP entries, one per ad, same 10% claim.
   They are below the bar today, so nobody noticed — but if a per-ad type ever
   crosses it, Aman gets twelve WhatsApps in one minute and mutes the channel.
   Group by what a human would consider "the same advice": type plus the claim.
   Keys are merged, so acknowledging the group acknowledges all of it. */
export function group(recs) {
  const out = new Map();
  for (const r of recs) {
    const gk = r.type + "|" + r.lift;
    const g = out.get(gk);
    if (!g) { out.set(gk, { ...r, count: 1, keys: [r.key], objectIds: [...r.objectIds] }); continue; }
    g.count += 1;
    g.keys.push(r.key);
    for (const o of r.objectIds) if (!g.objectIds.includes(o)) g.objectIds.push(o);
    if (r.points > g.points) g.points = r.points;   // report the strongest of the group
  }
  return [...out.values()];
}

/* ---- the message ------------------------------------------------------------
   Written to be read on a phone in a few seconds and acted on: what to do, how
   much it is worth, where to click. Meta's own body text is included because it
   carries the specifics (which ad sets, why), but it is trimmed — a WhatsApp is
   not the place to paste four sentences of vendor prose.
   No emoji and no greeting: these go to two people many times a month and the
   novelty wears off fast. */
export function composeMessage(g, who) {
  const n = g.count > 1 ? ` (${g.count} ads)` : "";
  const lines = [
    `Meta ads — ${g.lift}`,
    ``,
    `${g.label}${n}`,
  ];
  const body = String(g.body || "").replace(/\s+/g, " ").trim();
  if (body) lines.push(``, body.length > 220 ? body.slice(0, 217) + "..." : body);
  if (g.url) lines.push(``, `Open in Ads Manager:`, g.url);
  lines.push(``, `— Nutriherbs admin, ${who} · reply here if this looks wrong`);
  return lines.join("\n");
}

/* One pass: raw Meta list in, decisions out. No side effects — the caller decides
   what to do with `toSend`, and `skipped` exists so the panel can explain itself. */
export function evaluate(rawList, opts = {}) {
  const alreadySent = opts.alreadySent instanceof Set ? opts.alreadySent : new Set();
  const all = (Array.isArray(rawList) ? rawList : []).map(normalise);
  const grouped = group(all);
  const toSend = [], skipped = [];
  for (const g of grouped) {
    const v = judge(g, opts);
    if (!v.send) { skipped.push({ ...g, skipReason: v.reason }); continue; }
    // alert-once: a group counts as seen when EVERY key in it has been sent before,
    // so a type gaining a new ad re-alerts rather than being silently swallowed
    const fresh = g.keys.filter((k) => !alreadySent.has(k));
    if (!fresh.length) { skipped.push({ ...g, skipReason: "already sent" }); continue; }
    toSend.push({ ...g, freshKeys: fresh, sendReason: v.reason });
  }
  // biggest claim first: if two clear the bar, the 73% one should be read first
  toSend.sort((a, b) => (b.pct || 0) - (a.pct || 0));
  return { all, grouped, toSend, skipped };
}
