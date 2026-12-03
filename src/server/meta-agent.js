/* ==========================================================================
   META AUTOPILOT — Claude runs the Meta campaigns toward a form-fill goal (/admin/meta/agent).

   Owner, 2026-12-03: "create a feature where you as Claude are autonomous, but with a switch where you suggest
   what we should change in the campaigns; if set to autonomous you can do those things without asking. Your goal
   is to get 100 form fills."

   Modes (setting agent_mode): off (default) · suggest (proposes; the owner applies each one) · auto (applies).
   Every few hours (agent_interval_h, default 3) and on "Run now": a snapshot of the account (campaigns, ad sets,
   ads: status, daily budget, last-7-day and today spend, CPM, CTR, Meta results, OUR sales and payout), the goal
   progress and the last actions go to Claude (Anthropic API, anthropic_api_key, model agent_model, default
   claude-opus-5-5). Claude answers in JSON: a summary, actions, and tasks only the owner can do.

   GUARDRAILS (checked on the server for every action, in both modes, whatever Claude says):
   - only these actions: pause, start, budget (daily). Never create, delete, archive, change targeting or copy;
   - start only what the autopilot itself paused (an item the owner paused stays paused);
   - a daily budget moves at most agent_step_pct (default 25 %) at a time, at least ₹100, once per item per 24 h;
   - the total daily budget of everything running stays under agent_budget_cap (₹/day); autonomous mode cannot be
     switched on without a cap;
   - at most 5 actions per run.
   Every change goes through meta-manage's act() and its change log (ip "agent"), each with its reason, and can be
   undone from the page. ANTHROPIC_BASE overrides the endpoint (tests).
   ========================================================================== */
import crypto from "node:crypto";

const DAY = 86400000;
const ACTIONS = new Set(["pause", "start", "budget"]);
const MODES = new Set(["off", "suggest", "auto"]);
const clip = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const isId = (v) => /^\d{1,25}$/.test(String(v || ""));
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

const SYSTEM = `You are the autopilot for a small Meta (Facebook/Instagram) ad account. The account sends US car-insurance
shoppers (mostly 65+) to a landing page; a tap goes to a partner (Compare.com via Spunkstats) and a finished partner form is a
"form fill" (a sale) that pays about $22. Spend is in Indian rupees (INR), without GST. The goal: reach the form-fill target
(usually per US Eastern day) at a cost per form fill under the payout (break-even is given). Scale toward the target only
while the cost per form fill stays under break-even: more spend at a loss is not progress. If the target is far above what
the account can reach profitably now, say so in the summary and say what would have to be true (budget, audiences,
creatives) to get there. You decide what to change in the campaigns.

What you can change (and only this): pause or start a campaign, ad set or ad; set a new daily budget on a campaign or ad set
that already has a daily budget. The server enforces limits you must plan around: daily budget changes of at most the
step % at a time, once per item per 24 hours; the total daily budget of everything running stays under the cap; you may only
start items the autopilot itself paused; at most 5 actions per run.

How to judge: use OUR sales ("ours.sales", from the partner, the truth) and spend; Meta's "results" can lag or double
count. Small numbers are noisy: do not pause an ad set or ad on one bad day; give an ad roughly 1.5x the payout in spend
before calling it a loser; prefer moving budget toward what has the lowest cost per form fill with at least 2 sales.
Don't touch anything twice in 24 hours (Meta's learning resets). If nothing should change, return no actions; that is fine.
Anything you can't do yourself (new creatives, new campaigns, targeting, placements, partner/offer changes) goes into
owner_tasks, short and concrete.

Answer with JSON only:
{"summary":"2-3 sentences: where we stand vs the goal and why",
 "actions":[{"type":"pause|start|budget","id":"<id from the snapshot>","level":"campaign|adset|ad","name":"<its name>",
   "new_daily_budget":<INR, only for budget>,"reason":"one sentence with the numbers","confidence":"low|medium|high"}],
 "owner_tasks":[{"title":"...","why":"one sentence"}]}`;

export function createMetaAgent({ db, getSetting, setSetting, list, act, account, log, gemini }) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, at TEXT NOT NULL, mode TEXT, trigger TEXT, ok INTEGER,
    error TEXT, summary TEXT, actions TEXT, tasks TEXT, snapshot TEXT, model TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_at ON agent_runs(at)");

  const num = (k, d) => { const n = Number(getSetting(k)); return Number.isFinite(n) && n > 0 ? n : d; };
  function settings() {
    const mode = MODES.has(getSetting("agent_mode")) ? getSetting("agent_mode") : "off";
    return {
      mode, goal: num("agent_goal", 100), goalPeriod: getSetting("agent_goal_period") === "total" ? "total" : "day", goalStart: getSetting("agent_goal_start") || "", cap: num("agent_budget_cap", 0),
      stepPct: Math.min(50, num("agent_step_pct", 25)), intervalH: Math.max(1, Math.min(24, num("agent_interval_h", 3))),
      // which AI runs it (owner, 2026-12-03: "make it run with Gemini"): gemini (default, the panel's own Gemini key) or claude
      provider: getSetting("agent_provider") === "claude" ? "claude" : "gemini",
      model: getSetting("agent_provider") === "claude" ? (getSetting("agent_model") || "claude-opus-5-5") : (getSetting("agent_gemini_model") || "gemini-4-neon"),
      claudeKeySet: !!(getSetting("anthropic_api_key") || process.env.ANTHROPIC_API_KEY),
      geminiKeySet: !!(getSetting("gemini_api_key") || process.env.GEMINI_API_KEY),
      get keySet() { return this.provider === "claude" ? this.claudeKeySet : this.geminiKeySet; },
    };
  }
  function saveSettings(b) {
    const s = settings();
    if (b.cap !== undefined) { const c = Number(b.cap); if (!(c >= 0)) throw new Error("Budget cap must be a number."); setSetting("agent_budget_cap", String(Math.round(c))); }
    if (b.goal !== undefined) { const g = Math.round(Number(b.goal)); if (!(g >= 1 && g <= 100000)) throw new Error("Goal must be 1 or more."); setSetting("agent_goal", String(g)); }
    if (b.goalPeriod !== undefined) { if (!["day", "total"].includes(b.goalPeriod)) throw new Error("Goal is per day or in total."); setSetting("agent_goal_period", b.goalPeriod); }
    if (b.goalStart !== undefined) { if (b.goalStart && isNaN(Date.parse(b.goalStart))) throw new Error("Bad goal start date."); setSetting("agent_goal_start", b.goalStart ? new Date(b.goalStart).toISOString() : ""); }
    if (b.stepPct !== undefined) { const p = Number(b.stepPct); if (!(p >= 5 && p <= 50)) throw new Error("Step must be 5–50 %."); setSetting("agent_step_pct", String(p)); }
    if (b.intervalH !== undefined) { const h = Number(b.intervalH); if (!(h >= 1 && h <= 24)) throw new Error("Interval must be 1–24 hours."); setSetting("agent_interval_h", String(h)); }
    if (b.provider !== undefined) { if (!["gemini", "claude"].includes(b.provider)) throw new Error("Pick Gemini or Claude."); setSetting("agent_provider", b.provider); }
    if (b.model !== undefined && b.model !== "") {
      const m = clip(b.model, 60), prov = b.provider || settings().provider;
      if (prov === "claude") { if (!/^claude-[a-z0-9.-]+$/.test(m)) throw new Error("Model must be a Claude model id (claude-…)."); setSetting("agent_model", m); }
      else { if (!/^gemini-[a-z0-9.-]+$/.test(m)) throw new Error("Model must be a Gemini model id (gemini-…)."); setSetting("agent_gemini_model", m); }
    }
    if (b.apiKey !== undefined) { const k = clip(b.apiKey, 300); if (k && !/^sk-ant-[\w-]{10,}$/.test(k)) throw new Error("That doesn't look like an Anthropic API key (sk-ant-…)."); setSetting("anthropic_api_key", k); }
    if (b.mode !== undefined) {
      if (!MODES.has(b.mode)) throw new Error("Unknown mode.");
      const cap = b.cap !== undefined ? Number(b.cap) : s.cap;
      if (b.mode === "auto" && !(cap > 0)) throw new Error("Set a total daily budget cap before switching on autonomous mode.");
      if (b.mode !== "off" && !settings().keySet) throw new Error(settings().provider === "claude" ? "Add the Anthropic API key first." : "Add the Gemini API key in Settings first.");
      setSetting("agent_mode", b.mode);
      if (b.mode !== "off" && !getSetting("agent_goal_start")) setSetting("agent_goal_start", new Date().toISOString());
      log({ action: "agent_mode", level: "account", name: "autopilot", before: { mode: s.mode }, after: { mode: b.mode }, ok: true, ip: "owner" });
    }
    return settings();
  }

  /* form fills: partner sales (not rejected, not our tests) from a Meta ad. The goal is per day by default (owner,
     2026-12-03: "100 sales is for a day"), a US Eastern day like the Home page; "total" counts from the goal start. */
  const etDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  function etMidnight(day) {   // the instant a US Eastern day starts (04:00 or 05:00 UTC)
    for (const off of [4, 5]) { const t = Date.parse(day + "T0" + off + ":00:00Z"); if (etDay(t) === day && etDay(t - 1) !== day) return t; }
    return Date.parse(day + "T05:00:00Z");
  }
  function progress(s) {
    const now = Date.now(), today = etDay(now);
    const weekAgo = etMidnight(etDay(now - 6 * DAY));
    const since = s.goalPeriod === "day" ? etMidnight(today) : Date.parse(s.goalStart || new Date(now - 30 * DAY).toISOString());
    let rows = [];
    try { rows = db.prepare(`SELECT x.at, x.payout, MAX(c.utm_content) ad, MAX(c.utm_source) src FROM ins_conversions x
        JOIN ins_offer_clicks c ON c.click_id = x.click_id AND x.click_id <> '' WHERE x.status <> 'rejected' AND x.at >= ? GROUP BY x.id`).all(new Date(Math.min(since, weekAgo)).toISOString()); } catch {}
    rows = rows.filter((r) => isId(r.ad) && !/test$/i.test(String(r.src || "")));
    const inGoal = rows.filter((r) => Date.parse(r.at) >= since);
    const byDay = {}; for (let i = 6; i >= 0; i--) byDay[etDay(now - i * DAY)] = 0;
    for (const r of rows) { const d = etDay(Date.parse(r.at)); if (d in byDay) byDay[d]++; }
    return { period: s.goalPeriod, since: new Date(since).toISOString(), today, fills: inGoal.length, payout: r2(inGoal.reduce((a, r) => a + Number(r.payout || 0), 0)), goal: s.goal,
      last7Days: Object.entries(byDay).map(([day, n]) => ({ day, fills: n })) };
  }

  // the account as Claude sees it: every campaign, its ad sets and ads, last 7 days and today
  async function snapshot() {
    const a = await account();
    const slim = (x, extra) => ({ id: x.id, name: x.name, status: x.status, effective: x.effective, dailyBudget: x.dailyBudget || null,
      spend7d: r2(x.stats && x.stats.spend), impressions7d: (x.stats && x.stats.impressions) || 0, cpm7d: Math.round((x.stats && x.stats.cpm) || 0),
      ctr7d: r2(x.stats && x.stats.ctr), linkClicks7d: (x.stats && x.stats.linkClicks) || 0, metaResults7d: (x.stats && x.stats.results) || 0,
      ourSales7d: (x.ours && x.ours.sales) || 0, payout7dUSD: (x.ours && x.ours.payout) || 0, ...extra });
    const camps = await list("campaigns", "", "last_7d");
    const today = Object.fromEntries((await list("campaigns", "", "today")).map((x) => [x.id, x]));
    const out = [];
    for (const c of camps.filter((x) => x.effective !== "ARCHIVED")) {
      const live = c.status === "ACTIVE" || (c.stats && c.stats.spend > 0);
      const t = today[c.id] || {};
      const row = slim(c, { level: "campaign", objective: c.objective, spendToday: r2(t.stats && t.stats.spend), ourSalesToday: (t.ours && t.ours.sales) || 0, adsets: [] });
      if (live) {
        for (const s of await list("adsets", c.id, "last_7d")) {
          const as = slim(s, { level: "adset", optimization: s.optimization || "", targeting: s.targeting || null, ads: [] });
          if (s.status === "ACTIVE" || (s.stats && s.stats.spend > 0)) {
            for (const d of await list("ads", s.id, "last_7d")) as.ads.push(slim(d, { level: "ad", title: clip(d.creative && d.creative.title, 80) }));
          }
          row.adsets.push(as);
        }
      }
      out.push(row);
    }
    return { account: { name: a.name, currency: a.currency, timezone: a.timezone_name }, campaigns: out };
  }

  // the total daily budget of what is running (a campaign's own budget, else its running ad sets')
  function runningBudget(snap, change) {
    let total = 0;
    for (const c of snap.campaigns) {
      const cOn = change && change.id === c.id ? change.status !== "PAUSED" : c.status === "ACTIVE";
      if (!cOn) continue;
      const cb = change && change.id === c.id && change.budget != null ? change.budget : c.dailyBudget;
      if (cb) { total += Number(cb); continue; }
      for (const s of c.adsets) {
        const sOn = change && change.id === s.id ? change.status !== "PAUSED" : s.status === "ACTIVE";
        if (!sOn) continue;
        total += Number(change && change.id === s.id && change.budget != null ? change.budget : s.dailyBudget || 0);
      }
    }
    return r2(total);
  }
  const findIn = (snap, id) => { for (const c of snap.campaigns) { if (c.id === id) return c; for (const s of c.adsets) { if (s.id === id) return s; for (const d of s.ads) if (d.id === id) return d; } } return null; };
  const agentPaused = (id) => { try { const r = db.prepare("SELECT action FROM meta_changes WHERE object_id = ? AND ok = 1 AND action IN ('pause','start') ORDER BY at DESC LIMIT 1").get(id);
    const by = db.prepare("SELECT ip FROM meta_changes WHERE object_id = ? AND ok = 1 AND action = 'pause' ORDER BY at DESC LIMIT 1").get(id);
    return !!(r && r.action === "pause" && by && by.ip === "agent"); } catch { return false; } };
  const budgetChangedToday = (id) => { try { return !!db.prepare("SELECT 1 FROM meta_changes WHERE object_id = ? AND ok = 1 AND action = 'budget' AND at >= ? LIMIT 1").get(id, new Date(Date.now() - DAY).toISOString()); } catch { return false; } };

  // every action is checked here, in both modes, before it can reach Meta
  function check(x, snap, s) {
    const o = findIn(snap, x.id);
    if (!ACTIONS.has(x.type)) return "Not allowed: only pause, start and daily budget changes.";
    if (!o) return "Not an item in this ad account.";
    if (x.type === "pause") return o.status === "PAUSED" ? "Already paused." : "";
    if (x.type === "start") {
      if (o.status === "ACTIVE") return "Already running.";
      if (!agentPaused(o.id)) return "The owner paused this; the autopilot only restarts what it paused itself.";
      const after = runningBudget(snap, { id: o.id, status: "ACTIVE" });
      if (s.cap && after > s.cap) return `Would raise the running daily budget to ₹${after}, over the cap of ₹${s.cap}.`;
      return "";
    }
    // budget
    if (o.level === "ad") return "Budgets are on campaigns or ad sets.";
    if (!o.dailyBudget) return "This item has no daily budget of its own.";
    const nb = Math.round(Number(x.new_daily_budget));
    if (!(nb >= 100)) return "A daily budget must be at least ₹100.";
    const cur = Number(o.dailyBudget), step = Math.abs(nb - cur) / cur * 100;
    if (step > s.stepPct + 0.5) return `A ${Math.round(step)} % change; the limit is ${s.stepPct} % at a time (₹${Math.round(cur * (1 - s.stepPct / 100))}–₹${Math.round(cur * (1 + s.stepPct / 100))}).`;
    const after = runningBudget(snap, { id: o.id, budget: nb });
    if (s.cap && nb > cur && after > s.cap) return `Would raise the running daily budget to ₹${after}, over the cap of ₹${s.cap}.`;
    if (budgetChangedToday(o.id)) return "Its budget already changed in the last 24 hours (Meta's learning resets on each change).";
    return "";
  }
  async function execute(x, how) {
    const body = x.type === "budget" ? { id: x.id, action: "budget", kind: "daily", amount: Math.round(Number(x.new_daily_budget)), confirm: true } : { id: x.id, action: x.type, confirm: true };
    const r = await act(body, "agent");
    log({ action: "agent_" + x.type, id: x.id, name: x.name, level: x.level, before: null, after: { ...x, how }, ok: true, ip: "agent" });
    return r;
  }

  async function ask(s, user) {
    if (s.provider === "claude") return claude(s, user);
    const key = getSetting("gemini_api_key") || process.env.GEMINI_API_KEY || "";
    if (!key || !gemini) throw new Error("No Gemini API key.");
    return gemini({ key, model: s.model, system: SYSTEM, user });
  }
  async function claude(s, user) {
    const key = getSetting("anthropic_api_key") || process.env.ANTHROPIC_API_KEY || "";
    if (!key) throw new Error("No Anthropic API key.");
    const base = process.env.ANTHROPIC_BASE || "https://api.anthropic.com";
    const r = await fetch(base + "/v1/messages", { method: "POST", signal: AbortSignal.timeout(180000),
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: s.model, max_tokens: 4000, system: SYSTEM, messages: [{ role: "user", content: user }] }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("Claude API: " + clip((j.error && j.error.message) || r.status, 300));
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    const m = text.match(/\{[\s\S]*\}/); if (!m) throw new Error("Claude didn't answer in JSON.");
    return JSON.parse(m[0]);
  }

  let busy = false;
  async function run(trigger) {
    const s = settings();
    if (s.mode === "off" && trigger === "timer") return null;
    if (busy) throw new Error("A run is already going.");
    busy = true;
    const id = "ar_" + crypto.randomBytes(8).toString("base64url"), at = new Date().toISOString();
    let snap = null, out = null, err = "";
    const actions = [];
    try {
      snap = await snapshot();
      const p = progress(s);
      const fx = Number(getSetting("usd_inr_live") ? (JSON.parse(getSetting("usd_inr_live")).rate || 93) : 93) || 93;
      const recent = db.prepare("SELECT at, actions, summary FROM agent_runs WHERE ok = 1 ORDER BY at DESC LIMIT 5").all()
        .map((r) => ({ at: r.at, summary: clip(r.summary, 400), actions: (JSON.parse(r.actions || "[]")).map((x) => ({ type: x.type, name: x.name, budget: x.new_daily_budget, status: x.status, reason: clip(x.reason, 160) })) }));
      const user = JSON.stringify({ now: at, goal: p.period === "day"
          ? { formFillsPerDay: p.goal, dayIs: "US Eastern", todaySoFar: p.fills, todayStartedUTC: p.since, last7DaysFormFills: p.last7Days, payoutTodayUSD: p.payout }
          : { formFillsTotal: p.goal, sinceUTC: p.since, soFar: p.fills, payoutUSD: p.payout, last7DaysFormFills: p.last7Days },
        money: { payoutPerFormFillUSD: 22, inrPerUsd: fx, breakEvenCostPerFormFillINR: Math.round(22 * fx) },
        limits: { totalDailyBudgetCapINR: s.cap || "not set (suggest only)", runningDailyBudgetINR: runningBudget(snap), maxBudgetStepPct: s.stepPct, maxActionsPerRun: 5 },
        lastRuns: recent, account: snap });
      out = await ask(s, user);
      for (const x0 of (Array.isArray(out.actions) ? out.actions : []).slice(0, 5)) {
        const x = { type: clip(x0.type, 10), id: clip(x0.id, 30), level: clip(x0.level, 10), name: clip(x0.name, 200), reason: clip(x0.reason, 400),
          confidence: ["low", "medium", "high"].includes(x0.confidence) ? x0.confidence : "medium", ...(x0.type === "budget" ? { new_daily_budget: Math.round(Number(x0.new_daily_budget)) } : {}) };
        const o = findIn(snap, x.id); if (o) { x.name = o.name; x.level = o.level; if (x.type === "budget") x.old_daily_budget = o.dailyBudget; }
        const why = check(x, snap, s);
        if (why) { x.status = "blocked"; x.blocked = why; }
        else if (s.mode === "auto") { try { await execute(x, "auto"); x.status = "done"; x.doneAt = new Date().toISOString(); } catch (e) { x.status = "failed"; x.error = clip(e.message, 300); } }
        else x.status = "suggested";
        actions.push(x);
      }
    } catch (e) { err = clip(e.message, 500); }
    finally {
      busy = false;
      const tasks = out && Array.isArray(out.owner_tasks) ? out.owner_tasks.slice(0, 6).map((t) => ({ title: clip(t.title, 160), why: clip(t.why, 300) })) : [];
      db.prepare("INSERT INTO agent_runs (id, at, mode, trigger, ok, error, summary, actions, tasks, snapshot, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, at, s.mode, trigger, err ? 0 : 1, err, clip(out && out.summary, 1200), JSON.stringify(actions), JSON.stringify(tasks), JSON.stringify(snap || {}).slice(0, 200000), s.model);
    }
    if (err) throw new Error(err);
    return state();
  }

  function runRow(r) {
    return { id: r.id, at: r.at, mode: r.mode, trigger: r.trigger, ok: !!r.ok, error: r.error || "", summary: r.summary || "", model: r.model || "",
      actions: JSON.parse(r.actions || "[]"), tasks: JSON.parse(r.tasks || "[]") };
  }
  function state() {
    const s = settings();
    const runs = db.prepare("SELECT id, at, mode, trigger, ok, error, summary, actions, tasks, model FROM agent_runs ORDER BY at DESC LIMIT 20").all().map(runRow);
    const last = runs[0] || null;
    return { ok: true, settings: { ...s, keySet: s.keySet }, progress: progress(s), runs, nextRunAt: s.mode === "off" ? null : new Date((last ? Date.parse(last.at) : Date.now()) + s.intervalH * 3600000).toISOString(), busy };
  }

  // the owner applies or dismisses a suggestion, or undoes a change; each is checked again first
  async function decide(b) {
    const r = db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(String(b.run || "")); if (!r) throw new Error("Run not found.");
    const actions = JSON.parse(r.actions || "[]"); const x = actions[Number(b.i)]; if (!x) throw new Error("Action not found.");
    if (b.what === "dismiss") { if (x.status !== "suggested") throw new Error("Only a suggestion can be dismissed."); x.status = "dismissed"; }
    else if (b.what === "apply") {
      if (x.status !== "suggested") throw new Error("Only a suggestion can be applied.");
      if (b.confirm !== true) throw new Error("Please confirm first.");
      const snap = await snapshot(); const why = check(x, snap, settings());
      if (why) { x.status = "blocked"; x.blocked = why; }
      else { await execute(x, "owner"); x.status = "done"; x.doneAt = new Date().toISOString(); }
    } else if (b.what === "undo") {
      if (x.status !== "done") throw new Error("Only a change that was made can be undone.");
      if (b.confirm !== true) throw new Error("Please confirm first.");
      const back = x.type === "budget" ? { id: x.id, action: "budget", kind: "daily", amount: Number(x.old_daily_budget), confirm: true }
        : { id: x.id, action: x.type === "pause" ? "start" : "pause", confirm: true };
      if (x.type === "budget" && !(Number(x.old_daily_budget) > 0)) throw new Error("The old budget isn't known.");
      await act(back, "owner");
      log({ action: "agent_undo", id: x.id, name: x.name, level: x.level, before: x, after: back, ok: true, ip: "owner" });
      x.status = "undone"; x.undoneAt = new Date().toISOString();
    } else throw new Error("Unknown choice.");
    db.prepare("UPDATE agent_runs SET actions = ? WHERE id = ?").run(JSON.stringify(actions), r.id);
    return state();
  }

  // the timer: a run every intervalH hours while the mode is suggest or auto
  async function tick() {
    try {
      const s = settings(); if (s.mode === "off" || busy || !s.keySet) return;
      const last = db.prepare("SELECT at FROM agent_runs WHERE trigger = 'timer' OR trigger = 'owner' ORDER BY at DESC LIMIT 1").get();
      if (last && Date.now() - Date.parse(last.at) < s.intervalH * 3600000) return;
      await run("timer");
    } catch (e) { console.error("[meta-agent]", e.message); }
  }
  if (!process.env.META_AGENT_TIMER_OFF) setInterval(tick, 300000).unref?.();

  return { settings, saveSettings, state, run, decide, check, runningBudget, snapshot, tick };
}
