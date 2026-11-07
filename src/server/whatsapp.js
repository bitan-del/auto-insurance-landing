/* ==========================================================================
   WhatsApp sender — pluggable provider.
   provider: "log"         -> writes the message to the console (default, no setup)
   provider: "meta"        -> WhatsApp Business Cloud API (Meta), template message
   provider: "outreachpro" -> OutreachPro WhatsApp gateway (whatsapp.outreach-pro.in).
                              POST /api/sessions/{sessionId}/messages/send-text
                              with header X-API-Key and body { chatId, text }.
                              The chosen session IS the sender number (918588088955).
   --------------------------------------------------------------------------
   Meta business-initiated messages MUST use a pre-approved TEMPLATE. OutreachPro
   sends a free-form text from a connected (non-Cloud) session, so plain text works.
   provider: "doubletick"  -> official WhatsApp Business API. Approved TEMPLATE only.
                              NOTE: DoubleTick's edge blocks Node's HTTP/TLS fingerprint
                              (returns 403 FORBIDDEN) while accepting curl, so the request
                              is sent via the system `curl` binary, not Node fetch.
   ========================================================================== */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

// POST JSON via the system curl binary and return { status, json }. DoubleTick 403s
// Node's fetch (client fingerprinting), so curl is the only reliable path from Cloud Run.
async function curlPostJson(url, headers, bodyObj) {
  const args = ["-sS", "--max-time", "20", "-X", "POST", url];
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  args.push("--data-binary", JSON.stringify(bodyObj), "-w", "__HTTP__:%{http_code}");
  const { stdout } = await execFileAsync("curl", args, { timeout: 25000, maxBuffer: 1 << 20 });
  const i = stdout.lastIndexOf("__HTTP__:");
  const status = i >= 0 ? Number(stdout.slice(i + 9).trim()) : 0;
  let json = {}; try { json = JSON.parse(i >= 0 ? stdout.slice(0, i) : stdout); } catch {}
  return { status, json };
}

// GET JSON via curl, for the same reason. Used for the template list (approved copy).
export async function curlGetJson(url, headers) {
  const args = ["-sS", "--max-time", "20", url];
  for (const [k, v] of Object.entries(headers || {})) args.push("-H", `${k}: ${v}`);
  args.push("-w", "__HTTP__:%{http_code}");
  const { stdout } = await execFileAsync("curl", args, { timeout: 25000, maxBuffer: 4 << 20 });
  const i = stdout.lastIndexOf("__HTTP__:");
  const status = i >= 0 ? Number(stdout.slice(i + 9).trim()) : 0;
  let json = null; try { json = JSON.parse(i >= 0 ? stdout.slice(0, i) : stdout); } catch {}
  return { status, json };
}

function abandonedMessage(name) {
  const who = name ? name.split(" ")[0] : "ji";
  return `Hi ${who} 🙂 Aapne Nutriherbs Shilajit AshwaGold ka order shuru kiya tha, par woh complete nahi hua. ` +
    `Kya aap apna order confirm karna chahenge? Cash on Delivery available hai aur shipping bilkul free. ` +
    `Koi sawaal ho to yahin reply kar dijiye — hum aapki poori madad karenge. 🙏`;
}

function logSend(to, name) {
  console.log(`[whatsapp:LOG] would send to +${to}: ${abandonedMessage(name)}`);
  return { ok: true, info: "logged (provider=log)" };
}

// Fire-and-forget: mirror every send into Dakiya's unified per-client message log
// (so DoubleTick + Dakiya sends show up together in Tracking). Never throws.
function logToDakiya(params, channel, status) {
  try {
    const op = (params.config && params.config.whatsapp && params.config.whatsapp.outreachpro) || {};
    if (!op.apiKey || !op.baseUrl) return;
    const to = String(params.to || "").replace(/\D/g, "");
    if (!to) return;
    const text = params.text
      ? String(params.text).slice(0, 300)
      : params.kind
      ? `template:${params.kind}`
      : null;
    fetch(`${String(op.baseUrl).replace(/\/$/, "")}/api/message-events`, {
      method: "POST",
      headers: { "X-API-Key": op.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ phone: to, channel, kind: params.kind || null, text, status, source: "nutriherb" }),
    }).catch(() => {});
  } catch {
    /* logging must never break a send */
  }
}

/* FREE-FORM TEXT — the reply path for the WABA Flow inbox.
   Everything else in this file sends an approved TEMPLATE, because a business-initiated message
   has to be one. A reply to a customer is the opposite case: inside the 24-hour customer-service
   window WhatsApp allows plain text, and a template there would be absurd ("your order #123 is
   confirmed" in answer to "is it sugar free?").

   The window is NOT checked here. The caller owns it, because the caller is the only one that
   knows when the customer last wrote — the server passes `windowOpen` after reading wa_threads.
   Refusing without it would mean this module reaching into the database, and refusing silently is
   how a desk ends up thinking it replied when it did not.

   curl, not fetch, for the same reason as the template send: DoubleTick's edge 403s Node's TLS
   fingerprint from Cloud Run. */
export async function sendWhatsAppText({ to, text, windowOpen, config }) {
  const wa = (config && config.whatsapp) || {};
  const body = String(text || "").trim();
  if (!body) return { ok: false, info: "refused (empty message)" };
  if (windowOpen === false) {
    return { ok: false, closed: true, info: "refused (24h customer-service window has closed — send a template instead)" };
  }
  if (config && typeof config.blockedPhoneCheck === "function" && config.blockedPhoneCheck(to)) {
    return { ok: false, blocked: true, info: "skipped (do-not-message list)" };
  }
  if ((wa.provider || "log") !== "doubletick") {
    console.log(`[whatsapp] (log) text -> ${to}: ${body.slice(0, 120)}`);
    // Still recorded: without this the desk types a reply, the UI accepts it, and the message
    // never appears in the thread -- indistinguishable from a send that silently failed.
    try { if (config && typeof config.logOutboundWa === "function") config.logOutboundWa({ template: "reply", to, body }); } catch {}
    return { ok: true, info: "logged (no live provider)" };
  }
  const dt = wa.doubletick || {};
  if (!dt.apiKey || !dt.from) return { ok: false, info: "refused (DoubleTick apiKey/from not configured)" };
  const url = `${String(dt.baseUrl || "https://public.doubletick.io").replace(/\/$/, "")}/whatsapp/message/text`;
  /* UNLIKE the template endpoint, /whatsapp/message/text takes ONE message as the top-level object:
     { to, from, content: { text } } (docs.doubletick.io/docs/text-messages). Wrapping it in
     messages[] — the template shape — made DoubleTick answer 400 "content should not be empty" on
     every free-text reply from the inbox and every AI answer (2026-09-03, "i cannot reply"). */
  const payload = {
    to: "+" + String(to).replace(/\D/g, ""),
    from: "+" + String(dt.from).replace(/\D/g, ""),
    content: { text: body },
  };
  let res;
  try {
    res = await curlPostJson(url, { Authorization: dt.apiKey, "Content-Type": "application/json" }, payload);
  } catch (e) {
    throw new Error("doubletick curl failed: " + String(e.stderr || e.message || e).slice(0, 150));
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`doubletick ${res.status}: ${JSON.stringify(res.json).slice(0, 300)}`);
  const j = res.json;
  const m = Array.isArray(j) ? j[0] : (j && j.messages ? j.messages[0] : j);
  const status = String((m && (m.status || m.messageStatus)) || "").trim();
  // A 2xx can still carry a per-message FAILED — most often the window really was shut on their
  // side. Surface their reason rather than a bare "failed", or the desk retypes the same message.
  if (/fail|reject|error|invalid|undeliver/i.test(status)) {
    const reason = (m && (m.reason || m.failureReason || m.errorMessage || m.error)) || JSON.stringify(j).slice(0, 300);
    throw new Error(`doubletick ${status}: ${reason}`);
  }
  // Same log the templates write to, so a reply appears in the thread it answers.
  try { if (config && typeof config.logOutboundWa === "function") config.logOutboundWa({ messageId: m && m.messageId, template: "reply", to, body }); } catch {}
  return { ok: true, messageId: (m && m.messageId) || "", info: `doubletick ${status || "sent"}`.trim() };
}

export async function sendWhatsApp(params) {
  const provider = (params.config && params.config.whatsapp && params.config.whatsapp.provider) || "log";
  const channel =
    provider === "doubletick" ? "doubletick" : provider === "outreachpro" ? "dakiya" : provider === "meta" ? "meta" : "log";
  try {
    const res = await sendWhatsAppCore(params);
    const status = res && res.blocked ? "blocked" : res && res.deduped ? "deduped" : res && res.ok ? "sent" : "failed";
    logToDakiya(params, channel, status);
    return res;
  } catch (e) {
    logToDakiya(params, channel, "failed");
    throw e;
  }
}

async function sendWhatsAppCore({ to, name, text, kind, params, buttonParams, config, template }) {
  // Do-not-message list: numbers the merchant flagged (opened Razorpay / reached step 4 but never
  // ordered, etc.). config.blockedPhoneCheck is injected by the server. Skip silently — never send.
  if (config && typeof config.blockedPhoneCheck === "function" && config.blockedPhoneCheck(to)) {
    return { ok: false, blocked: true, info: "skipped (do-not-message list)" };
  }
  const wa = config.whatsapp || {};
  const provider = wa.provider || "log";
  const businessNumber = config.businessNumber || "";
  // custom text (e.g. order confirmation) overrides the default abandoned-cart copy
  const messageText = text || abandonedMessage(name);

  // DoubleTick = official WhatsApp Business API -> business-initiated messages MUST be
  // an approved TEMPLATE (free text is only allowed inside a 24h customer window).
  // `kind` selects the template (abandoned | orderConfirm); `params` fill its {{1}},{{2}}…
  if (provider === "doubletick") {
    const dt = wa.doubletick || {};
    // Per-flow master switch: this template is paused on DoubleTick from the admin (so Dakiya, run
    // separately, carries it). Skip the DoubleTick send — do not fall through to a real send.
    if (typeof config.dtFlowEnabled === "function" && !config.dtFlowEnabled(kind)) return logSend(to, name);
    const tmpl = String(template || "").trim() || (dt.templates && dt.templates[kind]) || (dt.templates && dt.templates.abandoned) || "";   // an explicit template name (campaigns) wins over the kind map
    if (!dt.apiKey || !dt.from || !tmpl) {
      console.warn("[whatsapp] provider=doubletick but apiKey/from/template missing; logging instead.");
      return logSend(to, name);
    }
    const placeholders = (Array.isArray(params) && params.length ? params : [name ? name.split(" ")[0] : "there"]).map(String);
    const url = `${String(dt.baseUrl || "https://public.doubletick.io").replace(/\/$/, "")}/whatsapp/message/template`;
    // templateData.body holds the {{n}} body vars; for a dynamic URL-button template we also
    // send templateData.buttons (DoubleTick requires it or the message is REJECTED).
    const templateData = { body: { placeholders } };
    if (Array.isArray(buttonParams) && buttonParams.length) {
      templateData.buttons = [{ type: "URL", parameter: String(buttonParams[0]) }];
    }
    const payload = {
      messages: [{
        to: "+" + String(to).replace(/\D/g, ""),
        from: "+" + String(dt.from).replace(/\D/g, ""),
        content: { templateName: tmpl, language: dt.language || "en", templateData },
      }],
    };
    let res;
    try {
      res = await curlPostJson(url, { Authorization: dt.apiKey, "Content-Type": "application/json" }, payload);
    } catch (e) {
      throw new Error("doubletick curl failed: " + String(e.stderr || e.message || e).slice(0, 150));
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`doubletick ${res.status}: ${JSON.stringify(res.json).slice(0, 300)}`);
    const j = res.json;
    const m = Array.isArray(j) ? j[0] : (j.messages ? j.messages[0] : j);
    const status = String((m && (m.status || m.messageStatus)) || "").trim();
    // A 2xx HTTP response can still carry a per-message FAILED/REJECTED status (bad template
    // params, unapproved template, recipient not on WhatsApp, missing button param, …). Surface
    // the actual reason instead of a bare "FAILED" so the dashboard shows what to fix.
    if (/fail|reject|error|invalid|undeliver/i.test(status)) {
      const reason = (m && (m.reason || m.failureReason || m.errorMessage || m.error
        || (m.errors && JSON.stringify(m.errors)) || (m.failure && JSON.stringify(m.failure)))) || JSON.stringify(j).slice(0, 400);
      console.error(`[whatsapp] doubletick ${status} template=${tmpl} params=${placeholders.length} -> ${JSON.stringify(j).slice(0, 500)}`);
      throw new Error(`doubletick ${status}: ${reason}`);
    }
    // Record the send (with the template name) into the WhatsApp Messages log for campaign analytics.
    /* The placeholders go into the log with the send. They are the only record of what this
       template ACTUALLY said to this customer -- DoubleTick holds the body, and its status
       webhooks carry neither. Without them a thread can only show "(template sent)". */
    try { if (config && typeof config.logOutboundWa === "function") config.logOutboundWa({ messageId: m && m.messageId, template: tmpl, to, vars: placeholders }); } catch {}
    return { ok: true, info: `doubletick ${status || (m && m.messageId) || "sent"}`.trim(), messageId: (m && m.messageId) || null };
  }

  if (provider === "meta") {
    const m = wa.meta || {};
    if (!m.phoneNumberId || !m.accessToken) {
      console.warn("[whatsapp] provider=meta but phoneNumberId/accessToken missing; logging instead.");
      return logSend(to, name, businessNumber);
    }
    const url = `https://graph.facebook.com/v21.0/${m.phoneNumberId}/messages`;
    const payload = {
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: m.template || "abandoned_cart",
        language: { code: m.language || "en" },
        // template body should contain one {{1}} placeholder for the first name
        components: [{ type: "body", parameters: [{ type: "text", text: name ? name.split(" ")[0] : "there" }] }],
      },
    };
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`meta ${res.status}: ${JSON.stringify(j)}`);
    return { ok: true, info: `meta sent ${j.messages?.[0]?.id || ""}`.trim() };
  }

  // provider "outreachpro" (Dakiya) is DELIBERATELY not implemented any more (2026-07-25).
  // Dakiya owns its own campaigns and does its own sending; this app must never push a customer
  // message through the Dakiya session. Refuse loudly rather than silently no-op, so a stray
  // WHATSAPP_PROVIDER=outreachpro in the env can't quietly route the whole order flow to Dakiya.
  if (provider === "outreachpro") {
    console.error("[whatsapp] provider=outreachpro is retired — this app no longer sends via Dakiya. Set WHATSAPP_PROVIDER=doubletick.");
    return { ok: false, info: "refused (Dakiya sending is retired — Dakiya owns its own campaigns)" };
  }

  // default
  return logSend(to, name);
}
