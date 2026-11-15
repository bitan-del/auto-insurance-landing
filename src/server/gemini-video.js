/* ==========================================================================
   GEMINI VIDEO JUDGE: the second engine beside Jev in Jev compare (owner, 14 Nov 2026).

   Jev reads text and still frames only. Gemini watches the whole video, sound included, which matters for
   insurance ads: the voiceover ("Drivers in Texas...") and the captions carry most of the message.

   Per comparison:
     1. upload   each video goes to the Gemini Files API once (resumable upload) and is referred to by its
                 file URI; Google deletes it after 48 hours. Images go inline.
     2. perceive Gemini Flash (`jev_vision_model`, default gemini-3.5-flash) writes a fixed-vocabulary breakdown
                 of each creative: format, hook type and exact hook words, voiceover, captions, call to action,
                 transcript, and Meta ad-policy risks. Code compares these; nothing here is free text only.
     3. judge    Gemini Decisions (`gemini_decision_model`, default gemini-decision-1) gets every creative plus the
                 breakdowns in ONE request (POST /v1beta/decisions, x-goog-api-key) and answers typed questions:
                 best (choice), worth_<k> and policy_<k> (noul), hook/clarity/trust/cta or stop/clarity/trust/fit
                 (score 0-4). Its probabilities are calibrated; the code turns them into a ranking.
   Request shape is from Google's Gen AI SDK 3.3.0 types (CreateDecisionRequest: model "models/<id>", input =
   content blocks, questions keyed by id; answers .choice/.probabilities/.confidence/.noul/.score).
   Noul criteria are { true_description, false_description }, NOT { true, false } (that is Jev's shape; Google
   rejects it with "Unknown parameter 'true'"). Choice criteria = { optionId: text }, score criteria = [levels].

   Cost: Decisions bills input tokens only ($0.10 per 1M, Google codelab, Nov 2026). The Flash rate below is an
   ESTIMATE for the cost line in the panel; check Google's price page and change FLASH_RATE if it differs.
   ========================================================================== */

export const GEMINI_BASE = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
export const RATES = {
  decisions: { in: 0.10, out: 0 },        // USD per 1M tokens (Google codelab)
  flash: { in: 0.30, out: 2.50 },         // USD per 1M tokens: ESTIMATE, see header
  jev: { in: 0.042, out: 0 },             // USD per 1M tokens (Google codelab, TypeSafe's rate)
};
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/* Fixed vocabulary for US auto-insurance ads, so two creatives can be compared in code. */
export const VOCAB = {
  format: ["ugc_talking_head", "skit", "text_on_screen", "slideshow", "news_style", "street_interview", "screen_recording", "animation", "stock_footage", "static_image"],
  hook_type: ["price_shock", "state_callout", "driver_group_callout", "question", "problem", "curiosity", "comparison", "urgency", "social_proof", "humour", "none"],
  persona: ["young_adult", "adult_30_55", "senior_55_plus", "couple_or_family", "no_person"],
  policy_risks: ["personal_attributes", "savings_or_price_claim", "guarantee", "fake_news_or_fake_ui", "government_affiliation", "unverifiable_stat", "sensational_or_shocking"],
};
const POLICY_LABEL = {
  personal_attributes: "says or implies something personal about the viewer (age, money, driving record)",
  savings_or_price_claim: "promises a saving or a price",
  guarantee: "guarantees a result",
  fake_news_or_fake_ui: "looks like a news story or a fake phone/app screen",
  government_affiliation: "suggests a government programme or seal",
  unverifiable_stat: "uses a number we can't back up",
  sensational_or_shocking: "sensational or shocking",
};
export { POLICY_LABEL };

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const pick = (list, v) => (list.includes(String(v || "").toLowerCase()) ? String(v).toLowerCase() : null);

function headers(key, extra) { return { "x-goog-api-key": key, ...(extra || {}) }; }

async function fetchJson(url, opt, label) {
  const r = await fetch(url, opt);
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = String((j && j.error && (j.error.message || j.error.status)) || (j && j.detail) || r.statusText || "").slice(0, 200);
    const e = new Error(label + " " + r.status + (msg ? ": " + msg : ""));
    e.status = r.status;
    throw e;
  }
  return j || {};
}

/* ---------- 1. upload ---------- */
export async function uploadVideo(key, buf, mime, displayName) {
  const start = await fetch(GEMINI_BASE + "/upload/v1beta/files", {
    method: "POST",
    headers: headers(key, {
      "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(buf.length), "X-Goog-Upload-Header-Content-Type": mime,
      "Content-Type": "application/json",
    }),
    body: JSON.stringify({ file: { display_name: clip(displayName, 100) || "ad video" } }),
    signal: AbortSignal.timeout(30000),
  });
  if (!start.ok) { const e = new Error("Gemini upload " + start.status); e.status = start.status; throw e; }
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("Gemini upload: no upload address returned");
  const done = await fetchJson(uploadUrl, {
    method: "POST",
    headers: { "Content-Length": String(buf.length), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: buf, signal: AbortSignal.timeout(300000),
  }, "Gemini upload");
  let file = done.file || {};
  // videos are processed before they can be used; wait for ACTIVE (usually a few seconds)
  for (let i = 0; i < 60 && file.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    file = await fetchJson(GEMINI_BASE + "/v1beta/" + file.name, { headers: headers(key), signal: AbortSignal.timeout(20000) }, "Gemini file");
  }
  if (file.state && file.state !== "ACTIVE") throw new Error("Gemini could not process the video (" + file.state + ")");
  if (!file.uri) throw new Error("Gemini upload: no file address returned");
  return { uri: file.uri, mime: file.mimeType || mime, name: file.name, expires: file.expirationTime || null };
}

/* ---------- 2. perceive ---------- */
const SEE_PROMPT = [
  "You are tagging a Facebook/Instagram ad for a US car-insurance quote comparison service. Watch the whole ad, listen to the",
  "audio, and read the on-screen text (and the ad text if given). Return ONLY a JSON object with exactly these keys:",
  "format: one of " + VOCAB.format.join(", ") + ";",
  "hook_type: what the first 3 seconds lead with, one of " + VOCAB.hook_type.join(", ") + ";",
  "hook_text: the exact words spoken or shown in the first 3 seconds (max 140 chars);",
  "persona: the main person shown, one of " + VOCAB.persona.join(", ") + ";",
  "voiceover: true/false; captions: true/false (burned-in subtitles);",
  "cta_text: the call to action as said or shown, or empty; mentions_state: the US state named, or empty;",
  "main_claim: the main promise in plain English (max 160 chars);",
  "transcript: what is said, in order (max 1200 chars, empty if silent);",
  "policy_risks: array of any of " + VOCAB.policy_risks.join(", ") + " that the ad does (Meta's personal-attributes rule:",
  "addressing the viewer as having a trait, e.g. 'Are you over 50?', 'Your bad credit'); empty array if none;",
  "summary: one plain sentence describing the ad.",
].join(" ");

export function cleanFeatures(x) {
  const f = x || {};
  return {
    format: pick(VOCAB.format, f.format), hook_type: pick(VOCAB.hook_type, f.hook_type), persona: pick(VOCAB.persona, f.persona),
    hook_text: clip(f.hook_text, 140), voiceover: !!f.voiceover, captions: !!f.captions, cta_text: clip(f.cta_text, 120),
    mentions_state: clip(f.mentions_state, 40), main_claim: clip(f.main_claim, 160), transcript: clip(f.transcript, 1200),
    policy_risks: [...new Set((Array.isArray(f.policy_risks) ? f.policy_risks : []).map((t) => String(t).toLowerCase()).filter((t) => VOCAB.policy_risks.includes(t)))],
    summary: clip(f.summary, 240),
  };
}

function mediaPart(it) {
  if (it.video) return { file_data: { mime_type: it.video.mime, file_uri: it.video.uri } };
  const f = it.frames[0];
  return { inline_data: { mime_type: f.format === "png" ? "image/png" : "image/jpeg", data: f.b64 } };
}

export async function perceive(key, model, it) {
  const url = GEMINI_BASE + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
  const parts = [mediaPart(it), { text: SEE_PROMPT + (it.caption ? "\nAd text that runs with it: " + clip(it.caption, 1500) : "") }];
  let last = null;
  for (const gen of [{ temperature: 0, responseMimeType: "application/json", thinkingConfig: { thinkingBudget: 0 } }, { temperature: 0, responseMimeType: "application/json" }]) {
    try {
      const j = await fetchJson(url, { method: "POST", headers: headers(key, { "Content-Type": "application/json" }),
        body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: gen }), signal: AbortSignal.timeout(120000) }, "Gemini Flash");
      const text = ((((j.candidates || [])[0] || {}).content || {}).parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
      const u = j.usageMetadata || {};
      return { features: cleanFeatures(JSON.parse(text.replace(/^[^{]*/, "").replace(/[^}]*$/, ""))),
        usage: { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } };
    } catch (e) {
      last = e;
      if (!(e.status === 400 && /think/i.test(e.message))) break;
    }
  }
  throw last || new Error("Gemini Flash did not return JSON");
}

/* ---------- 3. judge ---------- */
const LEVELS = (a, b, c, d, e) => [a, b, c, d, e];
export const GDIMS = {
  image: [
    ["stop", 0.35, "Scroll-stopping power in a Facebook or Instagram feed.", LEVELS("easy to scroll past", "weak", "average", "strong: makes people stop", "exceptional: very hard to scroll past")],
    ["clarity", 0.25, "Can a viewer tell within two seconds what is offered and why it matters?", LEVELS("unclear what is offered", "takes effort", "understandable after a moment", "clear at a glance", "instantly obvious offer, benefit and next step")],
    ["trust", 0.20, "Does it look trustworthy, without exaggerated or suspicious claims?", LEVELS("looks like a scam", "doubtful", "neutral", "credible", "highly credible")],
    ["fit", 0.20, "Does it speak to the audience described, in their language and situation?", LEVELS("wrong audience", "weak fit", "generic", "good fit", "made for exactly this audience")],
  ],
  video: [
    ["hook", 0.35, "The first three seconds, picture AND sound: would they make someone scrolling Reels or a feed keep watching?", LEVELS("no hook", "weak hook", "average hook", "strong hook", "exceptional hook: very hard to skip")],
    ["clarity", 0.25, "Across the whole video, is it clear what is offered and why it matters to the viewer?", LEVELS("unclear what is offered", "takes effort", "understandable", "clear offer and benefit", "instantly obvious offer and benefit")],
    ["trust", 0.15, "Does it look and sound trustworthy, without exaggerated or suspicious claims?", LEVELS("looks like a scam", "doubtful", "neutral", "credible", "highly credible")],
    ["cta", 0.25, "The ending: is there a clear call to action (spoken or shown) telling the viewer what to do next?", LEVELS("no call to action", "vague or hidden", "present", "clear", "clear and compelling with a reason to act now")],
  ],
};

const letter = (i) => String.fromCharCode(65 + i);

/* LEADS PER $100 (owner, 15 Nov 2026: "how many sales will I get per $100"). Both engines answer the same choice
   question per creative; its calibrated probabilities over these bands give an expected number. The midpoint of
   each band stands for it (12+ counts as 15). This is the models' read of how ads like it usually do, not this
   account's history: the panel says so, and real spend and leads should replace it once ads have run. */
export const LEAD_BANDS = [
  ["under_1", "fewer than 1 lead per $100 (each lead costs over $100)", 0.5],
  ["1_to_2", "1 to 2 leads per $100 (each lead costs about $50 to $100)", 1.5],
  ["2_to_4", "2 to 4 leads per $100 (each lead costs about $25 to $50)", 3],
  ["4_to_7", "4 to 7 leads per $100 (each lead costs about $14 to $25)", 5.5],
  ["7_to_12", "7 to 12 leads per $100 (each lead costs about $8 to $14)", 9.5],
  ["12_plus", "12 or more leads per $100 (each lead costs under about $8)", 15],
];
export function leadsQuestion(label) {
  return { type: "choice",
    instructions: "If $100 is spent on Facebook and Instagram ads running " + label + " for this product and audience in the US, how many leads"
      + " (people who complete the quote request form) will it bring? Think about the usual cost per lead for this kind of offer on Meta, then how much better or worse this creative is than a typical one.",
    criteria: Object.fromEntries(LEAD_BANDS.map((b) => [b[0], b[1]])) };
}
/* -> { expected, band, probabilities } or null */
export function parseLeads(a) {
  if (!a || !a.probabilities) return null;
  let tot = 0, exp = 0;
  for (const [id, , mid] of LEAD_BANDS) { const p = Number(a.probabilities[id]) || 0; tot += p; exp += p * mid; }
  if (!tot) return null;
  return { expected: Math.round((exp / tot) * 100) / 100, band: a.choice || null,
    probabilities: Object.fromEntries(LEAD_BANDS.map((b) => [b[0], Math.round(((Number(a.probabilities[b[0]]) || 0) / tot) * 1000) / 1000])) };
}

/* The middle half of the engines' averaged answer (25th to 75th percentile), in leads per $100: { low, high, highOpen }. */
const BAND_EDGES = { under_1: [0, 1], "1_to_2": [1, 2], "2_to_4": [2, 4], "4_to_7": [4, 7], "7_to_12": [7, 12], "12_plus": [12, 12] };
export function leadsRange(dists) {
  if (!dists || !dists.length) return null;
  const p = LEAD_BANDS.map((b) => dists.reduce((a, d) => a + (Number(d[b[0]]) || 0), 0) / dists.length);
  const at = (q) => { let c = 0; for (let i = 0; i < p.length; i++) { c += p[i]; if (c >= q) return i; } return p.length - 1; };
  const lo = at(0.25), hi = at(0.75);
  return { low: BAND_EDGES[LEAD_BANDS[lo][0]][0], high: BAND_EDGES[LEAD_BANDS[hi][0]][1], highOpen: LEAD_BANDS[hi][0] === "12_plus" };
}

export function buildDecisionsRequest(kind, items, ctx, features, model) {
  const keys = items.map((_, i) => letter(i));
  const what = kind === "image" ? "ad images" : "video ads";
  const intro = {
    task: "Compare these Facebook and Instagram " + what + " before any money is spent on them.",
    product: clip(ctx.product, 400), audience: clip(ctx.audience, 400),
    goal: "the most leads (completed quote requests) for the money spent, without being rejected under Meta's ad policies",
    ...(ctx.notes ? { what_works_in_this_market: clip(ctx.notes, 1500) } : {}),
  };
  const input = [{ type: "text", text: JSON.stringify(intro) }];
  items.forEach((it, i) => {
    const k = keys[i];
    const about = { creative: k, name: clip(it.name, 80) };
    if (it.caption) about.ad_text = clip(it.caption, 1500);
    if (it.duration) about.length_seconds = it.duration;
    if (features && features[i]) about.breakdown = features[i];
    input.push({ type: "text", text: "Creative " + k + ": " + JSON.stringify(about) });
    // No `name` on media blocks: Decisions rejects it ("Unknown parameter 'name'"). The text block above labels each one.
    if (it.video) input.push({ type: "video", uri: it.video.uri, mime_type: it.video.mime });
    else { const f = it.frames[0]; input.push({ type: "image", mime_type: f.format === "png" ? "image/png" : "image/jpeg", data: f.b64 }); }
  });
  const questions = {
    best: {
      type: "choice",
      instructions: "Which creative will bring the most leads (completed quote requests) for the money spent, for this product and audience?",
      criteria: Object.fromEntries(keys.map((k, i) => [k, "Creative " + k + " (" + clip(items[i].name, 80) + ")"])),
    },
  };
  for (const k of keys) {
    questions["worth_" + k] = { type: "noul", instructions: "Is Creative " + k + " worth a small test budget for this product, audience and goal?",
      criteria: { true_description: "worth testing: likely to bring leads at a reasonable cost", false_description: "not worth testing: likely to waste the budget" } };
    questions["policy_" + k] = { type: "noul",
      instructions: "Would Meta likely reject or restrict Creative " + k + "? Meta's rules for insurance ads ban implying the viewer's personal attributes (age, finances, driving record), guaranteed savings or prices, fake news or fake app screens, implied government affiliation and sensational content.",
      criteria: { true_description: "likely rejected or restricted", false_description: "likely approved" } };
    for (const [dim, , q, levels] of GDIMS[kind]) questions[dim + "_" + k] = { type: "score", instructions: "Rate Creative " + k + ". " + q, criteria: levels };
    questions["leads_" + k] = leadsQuestion("Creative " + k);
  }
  return { model: "models/" + String(model || "gemini-decision-1").replace(/^models\//, ""), input, questions };
}

export function summariseDecisions(kind, items, answers) {
  const keys = items.map((_, i) => letter(i));
  const best = answers.best || {};
  const probs = best.probabilities || {};
  const rows = keys.map((k, i) => {
    const scores = {};
    let w = 0, s = 0;
    for (const [dim, wt] of GDIMS[kind]) {
      const a = answers[dim + "_" + k];
      if (a && typeof a.score === "number") {
        const v = Math.max(0, Math.min(1, a.score / 4));
        scores[dim] = { value: Math.round(v * 100) / 100, confidence: a.confidence ?? null };
        w += wt; s += wt * v;
      }
    }
    const worth = answers["worth_" + k], pol = answers["policy_" + k];
    return { key: k, name: items[i].name, pBest: typeof probs[k] === "number" ? probs[k] : null,
      composite: w ? Math.round((s / w) * 100) / 100 : null,
      worth: worth && typeof worth.noul === "number" ? worth.noul : null,
      policyRisk: pol && typeof pol.noul === "number" ? pol.noul : null, leads100: parseLeads(answers["leads_" + k]), scores };
  });
  rows.sort((a, b) => (b.pBest ?? -1) - (a.pBest ?? -1) || (b.composite ?? -1) - (a.composite ?? -1));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { best: best.choice || (rows[0] && rows[0].key) || null, bestConfidence: best.confidence ?? null, ranking: rows };
}

export async function decide(key, body) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fetchJson(GEMINI_BASE + "/v1beta/decisions", { method: "POST", headers: headers(key, { "Content-Type": "application/json" }),
        body: JSON.stringify(body), signal: AbortSignal.timeout(180000) }, "Gemini Decisions");
    } catch (e) {
      last = e;
      if (!(e.status === 408 || e.status === 429 || e.status >= 500)) throw e;
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
    }
  }
  throw last;
}

/* The whole Gemini engine for one comparison. */
export async function runGemini({ key, kind, items, ctx, flashModel, decisionModel }) {
  const seen = await Promise.allSettled(items.map((it) => perceive(key, flashModel, it)));
  const features = seen.map((s) => (s.status === "fulfilled" ? s.value.features : null));
  const flashUsage = seen.reduce((a, s) => (s.status === "fulfilled" ? { in: a.in + s.value.usage.in, out: a.out + s.value.usage.out } : a), { in: 0, out: 0 });
  const featErrors = seen.map((s) => (s.status === "rejected" ? s.reason.message : null));
  const res = await decide(key, buildDecisionsRequest(kind, items, ctx, features, decisionModel));
  if (!res.answers) throw new Error("Gemini Decisions returned no answers" + (res.prompt_feedback && res.prompt_feedback.block_reason ? " (blocked: " + res.prompt_feedback.block_reason + ")" : ""));
  const summary = summariseDecisions(kind, items, res.answers);
  const decUsage = { in: (res.usage && res.usage.total_input_tokens) || 0, out: 0 };
  summary.ranking.forEach((r) => { const i = r.key.charCodeAt(0) - 65; r.features = features[i]; r.featureError = featErrors[i]; });
  return { summary, usage: { flash: flashUsage, decisions: decUsage }, model: decisionModel };
}

export function costOf(usage) {
  const c = (u, r) => (u ? (u.in * r.in + u.out * r.out) / 1e6 : 0);
  const parts = { decisions: c(usage.decisions, RATES.decisions), flash: c(usage.flash, RATES.flash), jev: c(usage.jev, RATES.jev) };
  return { ...parts, total: parts.decisions + parts.flash + parts.jev, usage, rates: RATES, flashRateIsEstimate: true };
}

/* Both engines → one ranking. Each engine's strength for a creative is its direct-pick probability when it made
   one, else its composite score; the combined score is the mean of what is available. "agree" = same #1. */
export function combine(items, gem, jev) {
  const keys = items.map((_, i) => letter(i));
  const strength = (sum, k) => {
    if (!sum) return null;
    const r = sum.ranking.find((x) => x.key === k);
    if (!r) return null;
    return r.pBest != null ? r.pBest : r.composite;
  };
  // pBest sums to 1 across creatives while composites don't: put both on the same footing by normalising
  const norm = (sum) => {
    if (!sum) return null;
    const v = Object.fromEntries(keys.map((k) => [k, strength(sum, k)]));
    const tot = Object.values(v).reduce((a, x) => a + (x || 0), 0);
    return tot ? Object.fromEntries(keys.map((k) => [k, (v[k] || 0) / tot])) : null;
  };
  const g = norm(gem), j = norm(jev);
  const rows = keys.map((k, i) => {
    const vals = [g && g[k], j && j[k]].filter((x) => x != null);
    const gr = gem && gem.ranking.find((x) => x.key === k), jr = jev && jev.ranking.find((x) => x.key === k);
    const lv = [gr && gr.leads100 && gr.leads100.expected, jr && jr.leads100 && jr.leads100.expected].filter((x) => x != null);
    const dists = [gr && gr.leads100, jr && jr.leads100].filter(Boolean).map((l) => l.probabilities);
    return { key: k, name: items[i].name, combined: vals.length ? Math.round((vals.reduce((a, x) => a + x, 0) / vals.length) * 1000) / 1000 : null,
      leadsPer100: lv.length ? Math.round((lv.reduce((a, x) => a + x, 0) / lv.length) * 100) / 100 : null,
      leadsRange: leadsRange(dists),
      gemini: g ? Math.round(g[k] * 1000) / 1000 : null, jev: j ? Math.round(j[k] * 1000) / 1000 : null,
      policyRisk: gr ? gr.policyRisk : null, geminiRank: gr ? gr.rank : null, jevRank: jr ? jr.rank : null };
  });
  rows.sort((a, b) => (b.combined ?? -1) - (a.combined ?? -1));
  rows.forEach((r, i) => { r.rank = i + 1; });
  const gTop = gem && gem.ranking[0] ? gem.ranking[0].key : null, jTop = jev && jev.ranking[0] ? jev.ranking[0].key : null;
  const agree = gTop && jTop ? gTop === jTop : null;
  // a "strong pick" needs Gemini's calibrated probability for #1 to be high, Jev not to disagree, and low policy risk
  const top = rows[0];
  const gp = gem && gem.ranking[0] ? gem.ranking[0].pBest : null;
  const strong = !!(top && gTop === top.key && gp != null && gp >= 0.6 && agree !== false && (top.policyRisk == null || top.policyRisk < 0.5));
  return { ranking: rows, best: top ? top.key : null, agree, strong, geminiTop: gTop, jevTop: jTop };
}
