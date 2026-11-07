// Reporting-only attribution. Keep the received UTM/referrer fields unchanged so
// an operator can still inspect a mistagged ad or a later touchpoint.
function hostname(value) {
  if (!value) return "";
  try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ""); }
  catch { return ""; }
}

function platformHost(value) {
  if (/(^|\.)instagram\.com$/.test(value)) return "instagram";
  if (/(^|\.)(facebook\.com|fb\.com)$/.test(value)) return "facebook";
  return "";
}

function platformTag(value) {
  const tag = value.toLowerCase();
  if (/^(ig|instagram|instagram_ads|ig_ads)$/.test(tag)) return "instagram";
  if (/^(fb|facebook|facebook_ads|fb_ads)$/.test(tag)) return "facebook";
  return platformHost(tag) || (/^https?:\/\//.test(tag) ? platformHost(hostname(tag)) : "");
}

const unresolvedSource = (value) => /^\{\{\s*site_source_name\s*\}\}$/i.test(value);
const genericMeta = (value) => /^(meta|meta_ads)$/i.test(value);

export function metaPlatform({ utm_source = "", referrer = "" } = {}) {
  const raw = String(utm_source || "").trim();
  const tagged = platformTag(raw);
  // Glutathione's ad links used utm_source=facebook on Instagram placements too.
  // Only reconcile Meta tags: an explicit email/Google/other campaign keeps its source.
  if (!raw || tagged || genericMeta(raw) || unresolvedSource(raw)) {
    return platformHost(hostname(referrer)) || tagged;
  }
  return "";
}

export function sourceOf(visit = {}) {
  const raw = String(visit.utm_source || "").trim();
  const platform = metaPlatform(visit);
  if (platform) return platform;
  if (genericMeta(raw)) return "meta";
  if (unresolvedSource(raw)) return hostname(visit.referrer) || "unknown";
  return raw || hostname(visit.referrer) || "direct";
}
