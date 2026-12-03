/* Autopilot (/admin/meta/agent, meta-agent.js) end to end against a fake Graph API and a fake Claude API.
 * Nothing leaves the machine.
 *   node tools/meta-agent-fixture.mjs           runs the checks and exits
 *   node tools/meta-agent-fixture.mjs --serve   stays up after the checks, for a look at the page
 */
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GPORT = 4790, APORT = 4791, SPORT = 4792, KEY = crypto.randomBytes(12).toString("hex"), ACC = "1234567";

// ---------------- fake Graph ----------------
// money in Meta's minor units (paise): 100000 = ₹1,000
const objs = {
  "100": { type: "campaign", id: "100", account_id: ACC, name: "B_Checkout", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_SALES", daily_budget: "100000" },
  "200": { type: "campaign", id: "200", account_id: ACC, name: "EmailList_Checkout", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_SALES" },
  "210": { type: "adset", id: "210", account_id: ACC, campaign_id: "200", name: "EmailList adset", status: "ACTIVE", effective_status: "ACTIVE", daily_budget: "50000", optimization_goal: "OFFSITE_CONVERSIONS" },
  "211": { type: "ad", id: "211", account_id: ACC, campaign_id: "200", adset_id: "210", name: "Walt", status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "9", title: "Same policy since the 90s?" } },
  "212": { type: "ad", id: "212", account_id: ACC, campaign_id: "200", adset_id: "210", name: "Compare_Best", status: "ACTIVE", effective_status: "ACTIVE", creative: { id: "8", title: "Don't stop at the first quote" } },
  "300": { type: "campaign", id: "300", account_id: ACC, name: "Owner paused", status: "PAUSED", effective_status: "PAUSED", objective: "OUTCOME_SALES", daily_budget: "30000" },
};
const posts = [];
const ins = { data: [{ spend: "1282.12", impressions: "125", clicks: "6", inline_link_clicks: "4", cpm: "10257", actions: [{ action_type: "link_click", value: "4" }, { action_type: "offsite_conversion.fb_pixel_lead", value: "1" }] }] };
const readAll = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c).toString())); });
const graph = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"); const p = u.pathname.replace(/^\/v\d+\.\d+/, "").replace(/^\/+/, ""); const seg = p.split("/");
  const body = await readAll(req); const form = (req.headers["content-type"] || "").includes("urlencoded") ? Object.fromEntries(new URLSearchParams(body)) : {};
  const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if ((u.searchParams.get("access_token") || form.access_token) !== "good_token") return j(400, { error: { message: "Invalid OAuth access token" } });
  if (req.method === "GET") {
    if (p === "act_" + ACC) return j(200, { id: "act_" + ACC, account_id: ACC, name: "SRF", currency: "INR", timezone_name: "Asia/Kolkata", account_status: 1 });
    if (p === "me/permissions") return j(200, { data: [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "granted" }] });
    if (seg[1] === "insights") return j(200, { data: [] });
    const lists = { campaigns: "campaign", adsets: "adset", ads: "ad" };
    if (seg.length === 2 && lists[seg[1]]) {
      const rows = Object.values(objs).filter((o) => o.type === lists[seg[1]] && (seg[0] === "act_" + ACC || o.campaign_id === seg[0] || o.adset_id === seg[0]));
      return j(200, { data: rows.map((o) => ({ ...o, insights: ins })) });
    }
    const o = objs[seg[0]]; if (!o) return j(400, { error: { message: "Unsupported get request" } });
    if (u.searchParams.get("metadata")) return j(200, { id: o.id, account_id: o.account_id });
    const onlyFor = { adset_id: ["ad"], campaign_id: ["ad", "adset"], objective: ["campaign"] };
    const askF = (u.searchParams.get("fields") || "").replace(/\{[^{}]*\}/g, "").split(",");
    const wrong = askF.find((f) => onlyFor[f] && !onlyFor[f].includes(o.type));
    if (wrong) return j(400, { error: { message: "(#100) Tried accessing nonexisting field (" + wrong + ")" } });
    return j(200, o);
  }
  if (req.method === "POST") {
    const o = objs[seg[0]]; if (!o) return j(400, { error: { message: "Unsupported post request" } });
    posts.push({ id: seg[0], form }); Object.assign(o, form); if (form.status) o.effective_status = form.status;
    return j(200, { success: true });
  }
  j(404, {});
});
await new Promise((r) => graph.listen(GPORT, r));

// ---------------- fake Claude ----------------
const asks = [], answers = [];
const geminiAsks = [];
const claude = http.createServer(async (req, res) => {
  const body = JSON.parse(await readAll(req) || "{}");
  const a = answers.shift() || { summary: "Nothing to change.", actions: [], owner_tasks: [] };
  res.writeHead(200, { "Content-Type": "application/json" });
  if (req.url.startsWith("/v1beta/models/")) {   // fake Gemini
    geminiAsks.push({ url: req.url, body });
    return res.end(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(a) }] } }] }));
  }
  asks.push({ headers: req.headers, body });
  res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "Here is my plan:\n" + JSON.stringify(a) }] }));
});
await new Promise((r) => claude.listen(APORT, r));

// ---------------- app server ----------------
const dataDir = fs.mkdtempSync(path.join(tmpdir(), "agent-"));
const srv = spawn(process.execPath, ["server.js"], { cwd: path.join(ROOT, "src/server"), stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, DATA_DIR: dataDir, PORT: String(SPORT), ADMIN_USER: "admin", ADMIN_PASS: KEY, META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "", SPK_SYNC_OFF: "1",
    META_AUTO_LEAD_OFF: "1", META_AGENT_TIMER_OFF: "1", ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "test_gemini", GEMINI_BASE: `http://127.0.0.1:${APORT}`, META_ADS_TOKEN: "good_token", META_AD_ACCOUNT_ID: ACC,
    META_GRAPH_BASE: `http://127.0.0.1:${GPORT}/v21.0`, ANTHROPIC_BASE: `http://127.0.0.1:${APORT}` } });
let log = ""; srv.stdout.on("data", (d) => (log += d)); srv.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${SPORT}/privacy`); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
const B = `http://127.0.0.1:${SPORT}`, H = { "X-Admin-Key": KEY };
const get = (p) => fetch(B + p, { headers: H }).then((r) => r.json());
const post = (p, b) => fetch(B + p, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

let passed = 0, failed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n   ", e.message); } }
const last = (s) => s.runs[0];
const byName = (run, type, id) => run.actions.find((x) => x.type === type && x.id === id);

await t("page and API need the admin login", async () => {
  assert.equal((await fetch(B + "/admin/meta/agent", { redirect: "manual" })).status, 302);
  assert.equal((await fetch(B + "/api/admin/meta/agent")).status, 401);
  const h = await (await fetch(B + "/admin/meta/agent", { headers: H })).text(); assert.ok(h.includes("Autopilot") && h.includes("FERUM AI"));
  const m = await (await fetch(B + "/admin/meta", { headers: H })).text(); assert.ok(m.includes('href="/admin/meta/agent"'));
});
await t("starts off, on Gemini with the panel's Gemini key, no cap", async () => {
  const s = await get("/api/admin/meta/agent"); assert.ok(s.ok, s.error);
  assert.equal(s.settings.mode, "off"); assert.equal(s.settings.provider, "gemini"); assert.equal(s.settings.keySet, true); assert.equal(s.settings.claudeKeySet, false); assert.equal(s.settings.cap, 0); assert.equal(s.settings.goal, 100); assert.equal(s.settings.goalPeriod, "day"); assert.equal(s.settings.model, "gemini-4-neon");
  assert.equal(s.progress.period, "day"); assert.equal(s.progress.last7Days.length, 7);
});
await t("Claude: suggest needs its key; autonomous needs a budget cap; a bad key is refused", async () => {
  let r = await post("/api/admin/meta/agent/settings", { provider: "claude", model: "claude-opus-5-5" }); assert.ok(r.ok, r.error); assert.equal(r.settings.keySet, false);
  r = await post("/api/admin/meta/agent/settings", { mode: "suggest" }); assert.equal(r.ok, false); assert.match(r.error, /API key/);
  r = await post("/api/admin/meta/agent/settings", { apiKey: "hello" }); assert.equal(r.ok, false);
  r = await post("/api/admin/meta/agent/settings", { apiKey: "sk-ant-test-0123456789abcdef" }); assert.ok(r.ok, r.error); assert.equal(r.settings.keySet, true);
  assert.ok(!JSON.stringify(r).includes("sk-ant-test"), "the key never goes back to the page");
  r = await post("/api/admin/meta/agent/settings", { mode: "auto" }); assert.equal(r.ok, false); assert.match(r.error, /cap/);
  r = await post("/api/admin/meta/agent/settings", { mode: "suggest" }); assert.ok(r.ok, r.error); assert.equal(r.settings.mode, "suggest"); assert.ok(r.settings.goalStart, "goal starts counting now");
});
await t("suggest: Claude gets the account; every action is checked; nothing changes in Meta", async () => {
  answers.push({ summary: "1 of 100. Move money to the ad set with the sale.", owner_tasks: [{ title: "Ask Spunkstats for a direct link", why: "Four redirects lose older users." }], actions: [
    { type: "pause", id: "212", reason: "₹400 spent, 0 sales." },
    { type: "budget", id: "210", new_daily_budget: 600, reason: "1 sale at ₹1,282." },
    { type: "budget", id: "100", new_daily_budget: 1600, reason: "Scale." },
    { type: "start", id: "300", reason: "Try it again." },
    { type: "create", id: "999", reason: "New campaign." },
    { type: "pause", id: "211", reason: "6th action, dropped." } ] });
  const s = await post("/api/admin/meta/agent/run", {}); assert.ok(s.ok, s.error);
  const run = last(s); assert.ok(run.ok, run.error); assert.equal(run.actions.length, 5, "at most 5 actions");
  assert.equal(byName(run, "pause", "212").status, "suggested");
  const b = byName(run, "budget", "210"); assert.equal(b.status, "suggested"); assert.equal(b.old_daily_budget, 500); assert.equal(b.name, "EmailList adset");
  assert.match(byName(run, "budget", "100").blocked, /25 %/);
  assert.match(byName(run, "start", "300").blocked, /owner paused/);
  assert.match(byName(run, "create", "999").blocked, /Not allowed/);
  assert.equal(run.tasks[0].title, "Ask Spunkstats for a direct link");
  assert.equal(posts.length, 0, "suggest mode changes nothing");
  const a = asks.pop(); assert.equal(a.body.model, "claude-opus-5-5"); assert.equal(a.headers["x-api-key"], "sk-ant-test-0123456789abcdef"); assert.equal(a.headers["anthropic-version"], "2023-06-01");
  const u = JSON.parse(a.body.messages[0].content); assert.equal(u.goal.formFillsPerDay, 100); assert.equal(u.goal.dayIs, "US Eastern");
  assert.ok(u.account.campaigns.some((c) => c.name === "EmailList_Checkout" && c.adsets[0].ads.length === 2), "campaigns, ad sets and ads");
  assert.equal(u.limits.runningDailyBudgetINR, 1500, "₹1,000 campaign + ₹500 ad set");
  assert.match(a.body.system, /JSON only/);
});
await t("apply a suggestion: it goes to Meta; the same budget can't move again within 24 h; undo puts it back", async () => {
  let s = await get("/api/admin/meta/agent"); const run = last(s); const i = run.actions.findIndex((x) => x.type === "budget" && x.id === "210");
  let r = await post("/api/admin/meta/agent/decide", { run: run.id, i, what: "apply" }); assert.equal(r.ok, false, "needs confirm");
  r = await post("/api/admin/meta/agent/decide", { run: run.id, i, what: "apply", confirm: true }); assert.ok(r.ok, r.error);
  assert.equal(last(r).actions[i].status, "done"); assert.deepEqual(posts.pop(), { id: "210", form: { ...posts.at(-1)?.form, daily_budget: "60000", access_token: "good_token" } });
  answers.push({ summary: "x", actions: [{ type: "budget", id: "210", new_daily_budget: 700, reason: "again" }], owner_tasks: [] });
  s = await post("/api/admin/meta/agent/run", {}); assert.match(byName(last(s), "budget", "210").blocked, /24 hours/);
  r = await post("/api/admin/meta/agent/decide", { run: run.id, i, what: "undo", confirm: true }); assert.ok(r.ok, r.error);
  assert.equal(objs["210"].daily_budget, "50000"); assert.equal(r.runs.find((x) => x.id === run.id).actions[i].status, "undone");
  const ch = await get("/api/admin/meta/changes"); assert.ok(ch.items.some((x) => x.action === "agent_budget") && ch.items.some((x) => x.action === "agent_undo"));
});
await t("dismiss a suggestion", async () => {
  const s = await get("/api/admin/meta/agent"); const run = s.runs[1]; const i = run.actions.findIndex((x) => x.type === "pause" && x.id === "212");
  const r = await post("/api/admin/meta/agent/decide", { run: run.id, i, what: "dismiss" }); assert.ok(r.ok, r.error);
  assert.equal(r.runs.find((x) => x.id === run.id).actions[i].status, "dismissed"); assert.equal(objs["212"].status, "ACTIVE");
});
await t("autonomous: changes are made by themselves, inside the cap; it restarts only what it paused", async () => {
  let r = await post("/api/admin/meta/agent/settings", { cap: 1800, mode: "auto" }); assert.ok(r.ok, r.error); assert.equal(r.settings.mode, "auto");
  answers.push({ summary: "Pause the loser, scale the winner.", owner_tasks: [], actions: [
    { type: "pause", id: "212", reason: "0 sales." },
    { type: "budget", id: "100", new_daily_budget: 1200, reason: "Best cost per sale." },   // 1200 + 500 = 1700, under 1800
    { type: "budget", id: "200", new_daily_budget: 600, reason: "x" } ] });                   // campaign 200 has no budget of its own
  r = await post("/api/admin/meta/agent/run", {}); assert.ok(r.ok, r.error); const run = last(r);
  assert.equal(byName(run, "pause", "212").status, "done"); assert.equal(objs["212"].status, "PAUSED");
  assert.equal(byName(run, "budget", "100").status, "done"); assert.equal(objs["100"].daily_budget, "120000");
  assert.match(byName(run, "budget", "200").blocked, /no daily budget/);
  // raising the ad set would pass the cap (1200 + 600 = 1800 is fine, 1200 + 625 is not)
  answers.push({ summary: "x", owner_tasks: [], actions: [{ type: "budget", id: "210", new_daily_budget: 625, reason: "x" }, { type: "start", id: "212", reason: "Retry with new copy." }] });
  r = await post("/api/admin/meta/agent/run", {}); const run2 = last(r);
  assert.match(byName(run2, "budget", "210").blocked, /cap/); assert.equal(objs["210"].daily_budget, "50000");
  assert.equal(byName(run2, "start", "212").status, "done", "it paused 212 itself, so it may start it"); assert.equal(objs["212"].status, "ACTIVE");
});
await t("progress counts Meta-ad partner sales since the goal started", async () => {
  const db = (await import("node:sqlite")).DatabaseSync; const d = new db(path.join(dataDir, "nutriherbs.db")); d.exec("PRAGMA busy_timeout = 5000");
  const now = new Date().toISOString();
  d.prepare("INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content) VALUES ('oc1', ?, 'compare', 'auto', 'cc1', 'nh1', 'fb', '200', '211')").run(now);
  d.prepare("INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content) VALUES ('oc2', ?, 'compare', 'auto', 'cc2', 'nh2', 'rdp_test', '200', '211')").run(now);
  for (const [id, cid, st] of [["x1", "cc1", "approved"], ["x2", "cc2", "approved"]]) d.prepare("INSERT INTO ins_conversions (id, at, dedupe, click_id, status, payout, currency) VALUES (?, ?, ?, ?, ?, 22, 'USD')").run(id, now, "spk:" + id, cid, st);
  let s = await get("/api/admin/meta/agent"); assert.equal(s.progress.fills, 1, "the test sale is left out"); assert.equal(s.progress.payout, 22);
  assert.equal(s.progress.last7Days.at(-1).fills, 1, "today's count in the 7-day list");
  d.prepare("UPDATE ins_conversions SET at = ? WHERE id = 'x1'").run(new Date(Date.now() - 2 * 86400000).toISOString());
  s = await get("/api/admin/meta/agent"); assert.equal(s.progress.fills, 0, "a sale two days ago isn't today's");
  const r = await post("/api/admin/meta/agent/settings", { goalPeriod: "total", goalStart: new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10) }); assert.ok(r.ok, r.error);
  assert.equal(r.progress.period, "total"); assert.equal(r.progress.fills, 1);
  await post("/api/admin/meta/agent/settings", { goalPeriod: "day" });
});
await t("Gemini runs it the same way, with the same limits", async () => {
  let r = await post("/api/admin/meta/agent/settings", { provider: "gemini", model: "gemini-4-neon", mode: "suggest" }); assert.ok(r.ok, r.error); assert.equal(r.settings.model, "gemini-4-neon");
  const bad = await post("/api/admin/meta/agent/settings", { model: "gpt-9" }); assert.equal(bad.ok, false);
  answers.push({ summary: "Gemini says hold.", owner_tasks: [], actions: [{ type: "budget", id: "210", new_daily_budget: 2000, reason: "too big" }, { type: "pause", id: "211", reason: "x" }] });
  r = await post("/api/admin/meta/agent/run", {}); assert.ok(r.ok, r.error); const run = last(r);
  assert.equal(run.summary, "Gemini says hold."); assert.equal(run.model, "gemini-4-neon");
  assert.match(byName(run, "budget", "210").blocked, /25 %/); assert.equal(byName(run, "pause", "211").status, "suggested");
  const g = geminiAsks.pop(); assert.match(g.url, /gemini-4-neon:generateContent\?key=test_gemini/);
  assert.match(g.body.systemInstruction.parts[0].text, /autopilot/); assert.match(g.body.contents[0].parts[0].text, /formFillsPerDay/);
});
await t("off: no runs from the timer; AI errors are shown, not thrown away", async () => {
  let r = await post("/api/admin/meta/agent/settings", { mode: "off" }); assert.equal(r.settings.mode, "off"); assert.equal(r.nextRunAt, null);
  r = await post("/api/admin/meta/agent/settings", { mode: "suggest" });
  claude.close(); await new Promise((res) => setTimeout(res, 50));
  r = await post("/api/admin/meta/agent/run", {}); assert.equal(r.ok, false);
  const s = await get("/api/admin/meta/agent"); assert.equal(last(s).ok, false); assert.ok(last(s).error);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) console.log(log.split("\n").filter((l) => /error|fail|agent/i.test(l)).slice(-20).join("\n"));
if (process.argv.includes("--serve")) { console.log(`serving ${B}/admin/meta/agent (admin / ${KEY})`); await new Promise(() => {}); }
srv.kill(); graph.close(); try { claude.close(); } catch {}
process.exit(failed ? 1 : 0);
