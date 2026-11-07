/* THE AD AN ORDER CAME THROUGH IS THE ONE CLICKED BEFORE IT (owner, 1 Oct 2026). A visits row is one per BROWSER
   and always carries that browser's LATEST touch (qVisitAttribution in server.js), so resolving an order's ad off the
   row as it is now credited every order the browser ever placed to whatever ad it clicked last: the Prepaid_receipt
   card (live 30 Sep) listed orders of 6, 9, 12 and 25 Sep, and six of its seven orders had come through other ads —
   the buyers only tapped Prepaid_receipt afterwards. The touchpoints log keeps every touch with its time, so the
   attribution an order had is the last touch AT OR BEFORE it: the same "most recent REAL channel touch" the
   self-referral repair restores, cut off at the order.

   ⚠️ A TOUCH WITHOUT AD TAGS IS NOT A TOUCH WITHOUT AN AD. touchpoints only gained utm_term / utm_content on 24 Sep
   2026 (aab6973, never backfilled), and the editorial pages sent no ad tags at all until 30 Sep (6df4d0c, whose replay
   repair back-filled the VISIT rows, not the touches). Before 24 Sep the visit row's ad set / ad also never moved with
   a later touch: they stayed the FIRST touch's. So a tagless touch takes the row's tags only while they can still be
   its own — no later tagged click has overwritten them, and it is the first touch or one of the same campaign — and
   otherwise its ad is unknown (`tagsUnknown`), never a NULL that reads as "no ad". The first cut of this fix read the
   NULLs as "no ad" and wiped correct ads off the ledger for about half an hour on 1 Oct 2026.

   Pure functions over what server.js hands in, so the regression fixture tests the real code, not a copy. */
export const NO_TOUCH = Object.freeze({ referrer: null, utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null,
  utm_content: null, fbclid: null, gclid: null, msclkid: null });

export function makeAdAsOf({ touchpointsFor, isChannelTouch, adNorm, tagVariants, adById = () => null }) {
  const touchTagged = (x) => !!(x && (x.utm_term || x.utm_content));
  const campKey = (x) => adNorm(String((x && x.utm_campaign) || ""));

  /* `tps` is the browser's touchpoints oldest first, when the caller has them batched. A browser with no touchpoints
     predates the log and keeps its row; one whose every touch is AFTER the order (a lead re-pointed onto a newer
     browser) has no known ad for it, and gets none rather than a later one. `later` carries the touches after the
     order, for "did a stored ad come from a click the buyer made afterwards?". */
  function visitAsOf(v, at, tps) {
    if (!v || !v.session_id) return v;
    const t = Date.parse(at || "");
    if (!Number.isFinite(t)) return v;
    if (!tps) { try { tps = touchpointsFor(v.session_id) || []; } catch { return v; } }
    if (!tps.length) return v;
    let real = null, any = null;
    const later = [];
    for (const tp of tps) {
      const ts = Date.parse(tp.occurred_at || "");
      if (!Number.isFinite(ts)) continue;
      if (ts > t) { later.push(tp); continue; }
      any = tp;
      if (isChannelTouch(tp)) real = tp;
    }
    const tp = real || any;
    if (!tp) return { ...v, ...NO_TOUCH, touchAt: "", tagsUnknown: false, later };
    let term = tp.utm_term, content = tp.utm_content, tagsUnknown = false;
    if (!touchTagged(tp)) {
      const i = tps.indexOf(tp);
      const rowIsItsOwn = !tps.slice(i + 1).some(touchTagged) && (i === 0 || campKey(tp) === campKey(tps[0]));
      if (rowIsItsOwn) { term = v.utm_term; content = v.utm_content; }
      else { term = null; content = null; tagsUnknown = true; }
    }
    return { ...v, referrer: tp.referrer, utm_source: tp.utm_source, utm_medium: tp.utm_medium, utm_campaign: tp.utm_campaign,
      utm_term: term, utm_content: content, fbclid: tp.fbclid, gclid: tp.gclid, msclkid: tp.msclkid,
      page: tp.page || v.page, touchAt: tp.occurred_at, tagsUnknown, later };
  }

  /* When an order counts as placed, for picking the touch before it. A completed order at its conversion — except a
     cart or checkout recovered later by a call or a WhatsApp nudge (recovery_via / recovered_cod), which was built in
     the session that made it, and a Glutathione draft closed by its glu_orders row (denied_by='glu-order', never given
     converted_at), timed at the close. A lead that is not an order yet, when it started. */
  function leadAdAt(l) {
    if (!l) return "";
    if (l.status !== "completed") return l.created_at || "";
    if (l.recovery_via || Number(l.recovered_cod) === 1) return l.created_at || l.converted_at || "";
    return l.converted_at || (l.denied_by === "glu-order" && l.denied_at) || l.created_at || "";
  }

  // does a stored ad fit a touch? (its id or its name is what the link carried)
  function adFitsTouch(adId, adName, v) {
    const content = String((v && v.utm_content) || "").trim();
    if (!content || !adId) return false;
    if (content === String(adId)) return true;
    const n = adNorm(adName || "");
    return !!n && tagVariants(content).includes(n);
  }
  // is a stored ad from the campaign this touch carries? null when either side does not say
  function sameCampaign(prev, v) {
    const c = String((v && v.utm_campaign) || "").trim();
    if (!c || c.includes("{{")) return null;
    const names = [prev && prev.campaign];
    let cat = null; try { cat = adById(prev && prev.ad_id); } catch { cat = null; }
    if (cat) names.push(cat.campaign);
    const keys = names.map((x) => adNorm(x || "")).filter(Boolean);
    if (cat && cat.campaignId && c === String(cat.campaignId)) return true;
    if (!keys.length) return null;
    const vs = tagVariants(c);
    return keys.some((k) => vs.includes(k));
  }

  /* Clear a stored ledger ad only on POSITIVE evidence that it came from a click the buyer made AFTER the order:
     - the stored ad was clicked after the order (otherwise nothing says it is a later click), and
     - the order has no touch of its own before it, or its own touch names a different ad, or — when its own touch names
       no ad (tagless, or an ad-set-only link) — that touch was in a different campaign. A later click on the SAME ad
       after a tagless touch is a re-click, not proof, and keeps the ad.
     A cold catalog, a missing visit row, or a touch that says nothing either way all keep the stored ad. */
  function adCameLater(prev, tv) {
    if (!prev || !prev.ad_id || !tv || !Array.isArray(tv.later) || !tv.later.length) return false;
    if (!tv.later.some((x) => adFitsTouch(prev.ad_id, prev.ad_name, x))) return false;
    if (tv.touchAt === "") return true;
    if (!tv.tagsUnknown && tv.utm_content) return !adFitsTouch(prev.ad_id, prev.ad_name, tv);
    return sameCampaign(prev, tv) === false;
  }

  return { visitAsOf, leadAdAt, adFitsTouch, adCameLater };
}
