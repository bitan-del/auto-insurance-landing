/* ==========================================================================
   DAKIYA — READ-ONLY mirror of the campaigns running inside Dakiya.

   As of 2026-07-25 this app runs NO Dakiya flow of its own. Dakiya (the OpenWA
   gateway at whatsapp.outreach-pro.in) owns its campaigns end to end: the copy,
   the step graph, the timing, the dedup, the daily caps and the actual sending.
   The app's only job is to READ what Dakiya did and show it in the admin.

   That boundary is enforced here, not just documented: dget() is the single
   READ exit point and it hard-refuses anything that is not a GET. Enrolling,
   starting/pausing a campaign and adding leads are still things only Dakiya
   should do, and there is deliberately no helper for any of them.

   ⚠️ ONE EXCEPTION EXISTS, ADDED 2026-08-28: sendAdminText(). The file used to say
   there was no write helper at all and that any future write must be "an explicit,
   separately-reviewed addition rather than something that slips in behind an
   existing helper". This is that addition, made explicit rather than smuggled:
   its own function, its own POST-only exit point, a name that says who it is for,
   and a hard refusal to touch anything campaign-shaped. It exists for ONE reason —
   operational alerts to our own staff (see ad-alerts.js) — and it must not become
   the way customer messaging happens. Customer messaging stays inside Dakiya's own
   campaigns, where the copy, timing, dedup and daily caps live.

   Best-effort throughout: every export resolves to { ok:false, error } instead
   of throwing, so a Dakiya outage degrades the Dakiya tab and nothing else.

   API surface used (all GET, all documented in Dakiya's own Swagger at
   /api/docs):
     GET /api/campaigns                  -> every campaign (id, name, status…)
     GET /api/campaigns/:id              -> one campaign + its ordered steps
     GET /api/campaigns/:id/stats        -> per-status lead counts + sentToday
     GET /api/campaigns/:id/meter        -> live send window / cap / due counts
     GET /api/campaigns/:id/leads        -> campaign_leads joined to the lead
     GET /api/campaigns/:id/analytics    -> timeseries + funnel + totals
     POST /api/campaigns/:id/pause       -> stop a running campaign (no body)
     POST /api/campaigns/:id/resume      -> restart a paused one (no body)

   Everything above the pause/resume pair is a read. Those two are the only
   writes this app makes to Dakiya, and they exist for one reason: the WABA flow
   engine and a Dakiya campaign must never own the same audience at once, and
   telling an operator "go and pause it over there" is how they end up running
   both. Anything else Dakiya can do (campaign CRUD, steps, enrol) stays out of
   this file deliberately — Dakiya owns its own campaigns.
   ========================================================================== */

const DEFAULT_BASE = "https://whatsapp.outreach-pro.in";

/* Resolve Dakiya credentials. `cfg` is the shape the server already keeps for
   the gateway (config.whatsapp.outreachpro) plus the DB-settings overrides the
   admin can set without a redeploy. Only the key is needed for campaign reads —
   the session id is a per-inbox concept and campaigns are account-wide. */
export function dakiyaCfg({ baseUrl, apiKey } = {}) {
  return {
    baseUrl: String(baseUrl || DEFAULT_BASE).replace(/\/$/, ""),
    apiKey: String(apiKey || ""),
    get configured() { return !!this.apiKey; },
  };
}

/* ⚠️ THE ONLY WRITE IN THIS MODULE. Sends one free-form WhatsApp to one of our own
   staff numbers. Separate from dget() on purpose: dget stays GET-only by
   construction, and this cannot be reached by accident from a read path.

   Free-form is possible here and NOT via DoubleTick, which is why the alerting
   feature uses Dakiya at all: WhatsApp Business templates need Meta approval per
   message shape, and every approved template on this account is customer-order
   copy (order_confirmation, abandon_cart_3 and so on). Dakiya is an OpenWA
   gateway, so /messages/send-text takes arbitrary text.

   ⚠️ FOR STAFF ALERTS ONLY. Nothing here dedupes, rate-limits or respects a send
   window, because it is aimed at two known internal numbers and the caller owns
   the "once per recommendation" rule. Pointing this at a customer would bypass
   every protection Dakiya's campaigns provide. If you need to message customers,
   use a campaign.

   Best-effort like the rest of the module: resolves { ok:false, error } and never
   throws, so a gateway outage cannot break the sweep that calls it. */
export async function sendAdminText(cfg, { sessionId, to, text, timeoutMs = 12000 } = {}) {
  if (!cfg || !cfg.apiKey) return { ok: false, error: "Dakiya API key not set" };
  const sid = String(sessionId || "").trim();
  if (!sid) return { ok: false, error: "Dakiya session id not set" };
  /* ⚠️ chatId, NOT a bare number, and the suffix is required. Dakiya's SendTextMessageDto wants
     { chatId, text } where chatId is "<digits>@c.us" for a person ("@g.us" would be a group).
     Sending { to: "918447232078" } — the obvious shape — returns a bare 400 Bad Request with no
     hint, which is how the first live send failed. Read from its own OpenAPI schema at
     /api/docs-json rather than guessed. Idempotent on the suffix so a caller that already passes
     a full chatId is not mangled. */
  const digits = String(to || "").replace(/\D/g, "");
  if (digits.length < 10) return { ok: false, error: "bad recipient number" };
  const chatId = String(to || "").includes("@") ? String(to).trim() : digits + "@c.us";
  const body = String(text || "").trim();
  if (!body) return { ok: false, error: "empty message" };
  // the schema caps text at 4096; trim rather than let the gateway reject the whole message
  const safe = body.length > 4000 ? body.slice(0, 3997) + "..." : body;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/api/sessions/${encodeURIComponent(sid)}/messages/send-text`, {
      method: "POST",
      headers: { "X-API-Key": cfg.apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ chatId, text: safe }),
      signal: ac.signal,
    });
    const raw = await res.text();
    let j; try { j = raw ? JSON.parse(raw) : null; } catch { j = null; }
    if (!res.ok) {
      const detail = (j && (j.message || j.error)) || raw.slice(0, 160);
      return { ok: false, error: `Dakiya send ${res.status}: ${detail}` };
    }
    return { ok: true, id: (j && (j.messageId || j.id)) || null, raw: j };
  } catch (e) {
    return { ok: false, error: e && e.name === "AbortError" ? "Dakiya send timed out" : (e.message || "Dakiya send failed") };
  } finally { clearTimeout(timer); }
}

/* The read helper. Still GET-only by construction — dpost() below is the single, deliberate
   exception, and it exists only for pause/resume. */
async function dget(cfg, path, { timeoutMs = 12000 } = {}) {
  if (!cfg || !cfg.apiKey) return { ok: false, error: "Dakiya API key not set" };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.baseUrl + path, {
      method: "GET",                                  // never anything else
      headers: { "X-API-Key": cfg.apiKey, Accept: "application/json" },
      signal: ac.signal,
    });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      const detail = (body && (body.message || body.error)) || text.slice(0, 160) || "";
      return { ok: false, status: res.status, error: `dakiya ${res.status}${detail ? ": " + detail : ""}` };
    }
    return { ok: true, data: body };
  } catch (e) {
    return { ok: false, error: e.name === "AbortError" ? "dakiya timed out" : String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

const enc = (v) => encodeURIComponent(String(v || ""));

/* ---- campaign reads ---------------------------------------------------- */

/* Pause / resume ONE campaign. Both take the id in the path and no body. Returns the same
   best-effort shape as every read here: { ok:false, error } rather than throwing, because a
   Dakiya outage must degrade this feature and nothing else. */
export async function setCampaignRunning(cfg, id, running) {
  return dpost(cfg, `/api/campaigns/${encodeURIComponent(id)}/${running ? "resume" : "pause"}`);
}
/* The ONLY write path in this module. Deliberately body-less: the two endpoints it serves take
   the id in the path and nothing else, so there is no shape here for a future caller to smuggle
   a campaign edit through. */
async function dpost(cfg, path, { timeoutMs = 12000 } = {}) {
  if (!cfg || !cfg.apiKey) return { ok: false, error: "Dakiya API key not set" };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.baseUrl + path, {
      method: "POST",
      headers: { "X-API-Key": cfg.apiKey, Accept: "application/json" },
      signal: ac.signal,
    });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      const detail = (body && (body.message || body.error)) || text.slice(0, 160) || "";
      return { ok: false, status: res.status, error: `dakiya ${res.status}${detail ? ": " + detail : ""}` };
    }
    return { ok: true, data: body };
  } catch (e) {
    return { ok: false, error: e.name === "AbortError" ? "dakiya timed out" : String(e.message || e) };
  } finally { clearTimeout(timer); }
}
export async function listCampaigns(cfg) {
  const r = await dget(cfg, "/api/campaigns");
  if (!r.ok) return r;
  const rows = Array.isArray(r.data) ? r.data : (r.data && r.data.items) || [];
  return { ok: true, campaigns: rows.map(normCampaign) };
}

export async function getCampaign(cfg, id) {
  const r = await dget(cfg, `/api/campaigns/${enc(id)}`);
  if (!r.ok) return r;
  return { ok: true, campaign: normCampaign(r.data), steps: normSteps(r.data && r.data.steps) };
}

export async function campaignStats(cfg, id) {
  const r = await dget(cfg, `/api/campaigns/${enc(id)}/stats`);
  return r.ok ? { ok: true, stats: r.data || {} } : r;
}

export async function campaignMeter(cfg, id) {
  const r = await dget(cfg, `/api/campaigns/${enc(id)}/meter`);
  return r.ok ? { ok: true, meter: r.data || {} } : r;
}

export async function campaignLeads(cfg, id) {
  const r = await dget(cfg, `/api/campaigns/${enc(id)}/leads`);
  if (!r.ok) return r;
  const rows = Array.isArray(r.data) ? r.data : (r.data && r.data.items) || [];
  return { ok: true, leads: rows.map(normLead) };
}

export async function campaignAnalytics(cfg, id, days = 30) {
  const d = Math.min(180, Math.max(1, Number(days) || 30));
  const r = await dget(cfg, `/api/campaigns/${enc(id)}/analytics?days=${d}`);
  return r.ok ? { ok: true, analytics: r.data || {} } : r;
}

/* One call for the admin's campaign list: every campaign plus its counts, so
   the tab renders in a single round trip from the browser's point of view.
   Stats are fetched concurrently and a per-campaign failure degrades to nulls
   rather than failing the whole page. */
export async function campaignOverview(cfg) {
  const list = await listCampaigns(cfg);
  if (!list.ok) return list;
  const withStats = await Promise.all(list.campaigns.map(async (c) => {
    const s = await campaignStats(cfg, c.id);
    return { ...c, stats: s.ok ? s.stats : null, statsError: s.ok ? null : s.error };
  }));
  return { ok: true, campaigns: withStats };
}

/* Full picture for one campaign (detail + steps + stats + meter + leads). */
export async function campaignDetail(cfg, id) {
  const [head, stats, meter, leads] = await Promise.all([
    getCampaign(cfg, id), campaignStats(cfg, id), campaignMeter(cfg, id), campaignLeads(cfg, id),
  ]);
  if (!head.ok) return head;
  return {
    ok: true,
    campaign: head.campaign,
    steps: head.steps,
    stats: stats.ok ? stats.stats : null,
    meter: meter.ok ? meter.meter : null,
    leads: leads.ok ? leads.leads : [],
    leadsError: leads.ok ? null : leads.error,
  };
}

/* ---- normalisers ------------------------------------------------------
   Dakiya's payloads carry a lot we don't render. Flattening here keeps the
   admin markup dumb and means a field rename upstream breaks one line. */

function normCampaign(c) {
  c = c || {};
  return {
    id: c.id || "",
    key: c.key || "",
    name: c.name || "(untitled)",
    status: String(c.status || "").toLowerCase(),   // draft|running|paused|completed
    stepCount: Array.isArray(c.steps) ? c.steps.length : (c.stepCount != null ? Number(c.stepCount) : null),
    dailyCap: c.dailyCap != null ? Number(c.dailyCap) : null,
    sendWindow: c.sendWindowStart && c.sendWindowEnd ? `${c.sendWindowStart}–${c.sendWindowEnd}` : "",
    sendDays: c.sendDays || null,
    createdAt: c.createdAt || c.created_at || null,
    updatedAt: c.updatedAt || c.updated_at || null,
  };
}

function normSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .slice()
    .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0))
    .map((s) => ({
      id: s.id || "",
      position: Number(s.position) || 0,
      kind: s.kind || s.type || "",                 // text | template | wait | …
      channel: s.channel || "",
      delay: s.delayMinutes != null ? Number(s.delayMinutes) : (s.delay != null ? Number(s.delay) : null),
      template: s.templateName || s.template || "",
      // trimmed: the admin shows a preview, not the whole script
      preview: String(s.body || s.text || s.content || "").slice(0, 220),
    }));
}

function normLead(cl) {
  cl = cl || {};
  const l = cl.lead || {};
  const name = [l.firstName, l.lastName].filter(Boolean).join(" ").trim();
  return {
    id: cl.id || "",
    leadId: cl.leadId || l.id || "",
    status: String(cl.status || "").toLowerCase(),  // pending|active|paused|replied|completed|failed|opted_out
    stepIndex: cl.currentStepIndex != null ? Number(cl.currentStepIndex) : null,
    lastSentAt: cl.lastSentAt || null,
    repliedAt: cl.repliedAt || null,
    completedAt: cl.completedAt || null,
    failureCount: Number(cl.failureCount) || 0,
    lastError: cl.lastError || "",
    assignedAt: cl.assignedAt || null,
    // from the joined lead
    phone: String(l.phone || "").replace(/\D/g, ""),
    name: name || l.pushName || "",
    tags: Array.isArray(l.tags) ? l.tags.map((t) => String(t)) : [],
    optedOut: !!l.optedOut,
    lastInboundAt: l.lastInboundAt || null,
    notes: l.notes || "",
    customFields: (l.customFields && typeof l.customFields === "object") ? l.customFields : {},
  };
}
