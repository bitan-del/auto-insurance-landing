/* Where a lead, partial form or partner click came from: "whatsapp", "meta" (Meta ads, directly) or "other".
 *
 *  whatsapp  the visit was tagged as WhatsApp (utm_source/utm_medium contains "whatsapp", or utm_source "wa"),
 *            came through a WhatsApp page (/your-quotes, click detail "whatsapp"; /your-request), or was referred
 *            by whatsapp.com / wa.me. A click-to-WhatsApp ad that leads to a chat and then to our link counts
 *            here, because the person reached us from the chat.
 *  meta      an ad click straight to our pages: a Facebook click id (fbclid, or the _fbc cookie Meta sets from it),
 *            or utm_source facebook / fb / instagram / ig / meta / an / messenger.
 *  other     everything else (direct visits, search, email, organic social without an ad click id).
 *
 * WhatsApp wins over Meta when both are present, since an explicit WhatsApp tag is the more specific answer.
 * The visit's first-touch record (visits table, joined by session id) fills in what the row itself lacks. */
export const SOURCES = ["whatsapp", "meta", "other"];

export function classifySource({ utm_source = "", utm_medium = "", fbclid = "", fbc = "", referrer = "", detail = "", page = "" } = {}) {
  const us = String(utm_source || "").toLowerCase().trim(), um = String(utm_medium || "").toLowerCase();
  const ref = String(referrer || "").toLowerCase(), pg = String(page || "").toLowerCase();
  if (/whatsapp/.test(us) || us === "wa" || /whatsapp/.test(um) || String(detail || "") === "whatsapp" ||
      /\/your-(quotes|request)(\/|\?|$)/.test(pg) || /(^|\/\/|\.)(whatsapp\.com|wa\.me)(\/|$)/.test(ref)) return "whatsapp";
  if (String(fbclid || "").trim() || /^fb\.\d\.\d+\./.test(String(fbc || "")) ||
      /^(facebook|fb|instagram|ig|meta|an|messenger|facebook_ads|fb_ads|meta_ads)$/.test(us)) return "meta";
  return "other";
}

/* The row's own fields plus its visit's first-touch fields (by session id). */
export function sourceFor(db, row = {}) {
  let v = null;
  if (row.session_id) {
    try { v = db.prepare("SELECT utm_source, utm_medium, fbclid, referrer, page FROM visits WHERE session_id = ?").get(String(row.session_id)); } catch {}
  }
  // the page address (e.g. the form's Referer) can carry the ad tags too
  let fromPage = {};
  try { const u = new URL(String(row.page || "")); fromPage = { utm_source: u.searchParams.get("utm_source") || "", utm_medium: u.searchParams.get("utm_medium") || "", fbclid: u.searchParams.get("fbclid") || "" }; } catch {}
  const tagged = classifySource({ ...row, utm_source: row.utm_source || fromPage.utm_source, utm_medium: row.utm_medium || fromPage.utm_medium, fbclid: row.fbclid || fromPage.fbclid });
  if (tagged !== "other" || !v) return tagged;
  return classifySource({ ...v, detail: row.detail, fbc: row.fbc });
}

/* Fills in the source of rows saved before this existed (or saved without one). Cheap: only rows still empty. */
export function backfillSources(db, table, idCol, cols) {
  try {
    const rows = db.prepare(`SELECT ${idCol} AS _id, ${cols.join(", ")} FROM ${table} WHERE source IS NULL OR source = '' LIMIT 5000`).all();
    if (!rows.length) return 0;
    const up = db.prepare(`UPDATE ${table} SET source = ? WHERE ${idCol} = ?`);
    for (const r of rows) up.run(sourceFor(db, r), r._id);
    return rows.length;
  } catch (e) { console.error("[lead-source] backfill " + table + " failed:", e.message); return 0; }
}
