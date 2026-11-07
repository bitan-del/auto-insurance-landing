/* ==========================================================================
   TELEGRAM ADDRESS LOOKUP — client for the tools/tg-address-bridge sidecar.

   The bridge is a Telethon userbot on the Mac that sends a phone number into
   one Telegram chat and parses the reply. It cannot live in this process:
   Cloud Run scales to zero and rotates egress IPs, both of which break an
   MTProto session. So this module is a thin HTTP client, reached over the same
   cloudflared pattern dakiya.js uses.

   Everything here returns a SUGGESTION. Nothing in this file writes to a
   lead's real address fields — that is a separate, explicit accept step in
   server.js, because silently replacing a customer-typed address turns a
   recoverable bad address into a confidently wrong one, and a wrong address is
   the RTO this whole feature exists to prevent.
   ========================================================================== */

const UA = "Nutriherbs-TgAddr/1.0";

export function tgCfg({ baseUrl, apiKey, target, enabled, auto } = {}) {
  return {
    baseUrl: String(baseUrl || "").trim().replace(/\/$/, ""),
    apiKey: String(apiKey || "").trim(),
    target: String(target || "").trim(),
    enabled: !!enabled,
    auto: !!auto,
  };
}

export const tgConfigured = (cfg) => !!(cfg && cfg.baseUrl && cfg.apiKey);

async function call(cfg, path, { method = "GET", body, timeout = 20000 } = {}) {
  if (!tgConfigured(cfg)) return { ok: false, error: "not_configured" };
  try {
    const res = await fetch(cfg.baseUrl + path, {
      method,
      headers: {
        "X-API-Key": cfg.apiKey,
        "User-Agent": UA,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeout),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: j.error || `bridge ${res.status}`, status: res.status };
    return j;
  } catch (e) {
    // The bridge being down is the normal failure here (Mac asleep, tunnel
    // restarting). Surface it as offline rather than throwing into a handler.
    const offline = /abort|timeout|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(e.message || "");
    return { ok: false, error: offline ? "bridge_offline" : e.message };
  }
}

export const tgHealth = (cfg) => call(cfg, "/health", { timeout: 8000 });
export const tgDialogs = (cfg) => call(cfg, "/dialogs", { timeout: 20000 });
export const tgSetTarget = (cfg, target) =>
  call(cfg, "/config", { method: "POST", body: { target }, timeout: 20000 });

/* One lookup. `enrichPin` is optional and comes from server.js so we reuse the
   India Post cache already there: a reply that carries a pincode but no city or
   state is very common, and the pincode alone is enough to fill both. */
const MAX_CANDIDATES = 40;

/* One lookup. The reply is paginated behind an inline keyboard, so the bridge may
   spend a minute walking 22 pages before it answers — hence the long timeout here
   rather than the default.

   Returns EVERY address the reply yielded, ranked, under `candidates`, with the
   best one also flattened onto the top level. The operator picks; see the Address
   lookup panel. Nothing here decides which address is correct. */
export async function tgLookup(cfg, phone, { enrichPin } = {}) {
  const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) return { ok: false, error: "10-digit phone required" };
  if (!cfg.enabled) return { ok: false, error: "disabled" };

  const r = await call(cfg, "/lookup", { method: "POST", body: { phone: digits }, timeout: 180000 });
  if (!r || r.ok === false) return r || { ok: false, error: "no_response" };
  if (!r.found) {
    return { ok: true, found: false, reason: r.reason || "no_data",
      raw: r.raw || "", pages: Number(r.pages) || 1 };
  }

  /* Fill city/state from the pincode wherever the reply did not carry them. This
     feed almost never labels them — they are buried at the tail of the address —
     and India Post is a better source than the repeated district tokens in the
     string. pinResolve is cached per pincode, so repeats across candidates are free. */
  const cands = Array.isArray(r.candidates) ? r.candidates.slice(0, MAX_CANDIDATES) : [];
  for (const c of cands) {
    c.address = String(c.address || "");
    c.name = String(c.name || "");
    c.pincode = String(c.pincode || "");
    c.city = String(c.city || "");
    c.state = String(c.state || "");
    c.confidence = Number(c.confidence) || 0;
    if (enrichPin && c.pincode) {
      try {
        const p = await enrichPin(c.pincode);
        if (p && p.ok) {
          if (!c.city) c.city = p.city || "";
          if (!c.state) c.state = p.state || "";
          c.pinVerified = true;
        } else if (p && p.ok === false) {
          // India Post does not know it: flag rather than ship to a pincode that
          // does not exist. Shown as a warning beside that candidate.
          c.pinVerified = false;
        }
      } catch { /* enrichment is a bonus, never a failure */ }
    }
  }

  const best = cands[0] || {};
  return {
    ok: true, found: true, phone: digits,
    name: best.name || r.name || "",
    address: best.address || "", city: best.city || "",
    state: best.state || "", pincode: best.pincode || "",
    confidence: best.confidence || 0,
    pinVerified: best.pinVerified,
    candidates: cands,
    records: Number(r.records) || 0,
    pages: Number(r.pages) || 1,
    matchedPhone: !!r.matchedPhone,
    raw: r.raw || "",
  };
}
