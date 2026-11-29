/* WhatsApp CRM (owner's own platform, waba.outreach-pro.in) connected to Ferrum (owner, 2026-11-29: "I made an API
 * for my platform, connect it with Ferrum"; "show the WhatsApp data in its own panel called WhatsApp, do not clutter
 * the home page"; "visited our page and partner clicks: the API doesn't track them, you need to find them").
 * The CRM sends the WhatsApp campaigns ("Test Campaign N/.../Florida": one template per campaign, contacts tagged with
 * their state). Its public REST API (/api/v1, Bearer key) has no campaign stats, so Ferrum reads conversations and
 * their messages and keeps one row per message: direction, template, status (sent / delivered / read / failed), when,
 * the contact's state tag and country. No names, phones, emails or message text are stored; an inbound reply only
 * keeps a "stop" flag (STOP / unsubscribe / wrong number ...).
 *
 *   key   WACRM_API_KEY in the server .env (or the wacrm_api_key setting); base WACRM_API_BASE (default below)
 *   sync  every 20 min: list conversations newest first back to the last 3 days (21 on the first run), then fetch the
 *         messages of conversations that are new, have a newer last message, or still have a template that is only
 *         "sent"/"delivered" from the last 24 h (a status that can still move to read / failed). 2 requests at a time:
 *         8 at a time got HTTP 429 on 2026-11-29.
 *   /admin/whatsapp              the WhatsApp panel (wacrm.html)
 *   GET  /api/admin/whatsapp     the panel's numbers: ?range=today|yesterday|7|30|custom&from&to (US Eastern days), &all=1
 *   GET  /api/admin/wacrm        connection status, last sync, row counts
 *   whatsappSids()               visitor ids of real WhatsApp visitors, for the heat map's who=whatsapp (server.js)
 *   POST /api/admin/wacrm/sync   sync now
 *   GET/POST /api/admin/whatsapp/advice   the last AI suggestions / ask Gemini for new ones (same ?range= as the panel)
 *   POST /api/admin/wacrm/rates  {us, in} rupees per delivered utility message ({reset:true} = the defaults below)
 *
 * Site visits, partner clicks and sales come from Ferrum's own tables (visits, ins_offer_clicks, ins_conversions), and
 * are tied to a campaign by, in order: the link's utm_content = the CRM contact id (exact: their template, state and
 * name, the name looked up live in the CRM and kept in memory only), utm_campaign naming a template, utm_source "test_<state>"
 * (test_florida), or the visitor's US state (each campaign goes to one state). Real traffic leaves out India (the
 * team), bots and our own *_test checks, as Home does; on the CRM side it counts US (+1) numbers only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withHeader } from "./panel-header.js";
import { classifySource } from "./lead-source.js";
import { resolveRange, BOT, TEAM_COUNTRY, TEST_TAG, TEST_ID } from "./affiliate-home.js";
import { gemini } from "./strategist.js";

const BASE_DEFAULT = "https://waba.outreach-pro.in/api/v1";
const EVERY_MS = 20 * 60000;
const STOP_RE = /\b(stop|unsubscribe|remove me|don'?t (text|message)|wrong number|not interested)\b/i;
const STATE_TAG = /^[A-Z]{2}$/;
const STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska",
  NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio",
  OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas",
  UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "Washington DC" };

const STATE_BY_NAME = Object.fromEntries(Object.entries(STATES).map(([k, v]) => [v.toLowerCase(), k]));
/* "test_florida" / "test_new_york" / "test_fl" -> FL; anything else -> "" */
const stateFromTag = (us) => { const m = /^test[_\-\s.]?([a-z][a-z_\-\s.]*)$/i.exec(String(us || "").trim()); if (!m) return "";
  const n = m[1].replace(/[_\-.]+/g, " ").trim().toLowerCase(); return STATE_BY_NAME[n] || (STATES[n.toUpperCase()] ? n.toUpperCase() : ""); };
/* the visit's geo_region ("Florida" or "FL") -> FL */
const stateFromRegion = (r) => { const x = String(r || "").trim(); return STATES[x.toUpperCase()] ? x.toUpperCase() : STATE_BY_NAME[x.toLowerCase()] || ""; };
const countryOf = (phone) => { const p = String(phone || "").replace(/[^\d+]/g, ""); return /^\+?1\d{10}$/.test(p) ? "us" : /^\+?91\d{10}$/.test(p) ? "in" : p ? "other" : ""; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* the CRM sends "2026-11-28T19:28:16.950523+00:00"; Ferrum compares ISO "...Z" strings, so store that form */
const isoZ = (t) => { const d = new Date(t || ""); return isNaN(d) ? "" : d.toISOString(); };

/* What Meta charges per delivered utility template, in rupees (owner, 2026-11-29: "as WhatsApp utility message prices
   are, add a small box showing the price incurred in rupees"). Meta bills a template when it is DELIVERED; failed or
   never-delivered sends cost nothing, and replies inside the 24 h window (the AI's) are free. Defaults from the
   Oct 2026 rate card: North America utility US$0.0034 (about Rs 0.32 at Rs 95 / $), India utility Rs 0.115.
   The owner can change both on the WhatsApp panel (setting wacrm_rates); other countries use the US rate. */
const DEFAULT_RATES = { us: 0.32, in: 0.115 };

export function createWaCrm({ db, getSetting, setSetting = null, isAuthed, send, fetchImpl = fetch, log = console }) {
  db.exec(`CREATE TABLE IF NOT EXISTS wacrm_conversations (id TEXT PRIMARY KEY, last_message_at TEXT, state TEXT, tags TEXT, country TEXT, seen_at TEXT);
    CREATE TABLE IF NOT EXISTS wacrm_messages (id TEXT PRIMARY KEY, conversation_id TEXT, direction TEXT, sender_type TEXT, content_type TEXT,
      template_name TEXT, status TEXT, created_at TEXT, stop INTEGER DEFAULT 0, synced_at TEXT);
    CREATE INDEX IF NOT EXISTS wacrm_messages_at ON wacrm_messages(created_at);
    CREATE INDEX IF NOT EXISTS wacrm_messages_conv ON wacrm_messages(conversation_id);
    CREATE TABLE IF NOT EXISTS wacrm_state (k TEXT PRIMARY KEY, v TEXT);`);
  // the CRM contact id (a UUID, no personal data) so a visit whose link carries it can be named (2026-11-29)
  try { db.exec("ALTER TABLE wacrm_conversations ADD COLUMN contact_id TEXT"); } catch { /* already there */ }
  try { db.exec("CREATE INDEX IF NOT EXISTS wacrm_conversations_contact ON wacrm_conversations(contact_id)"); } catch {}
  const getS = (k) => { try { return (db.prepare("SELECT v FROM wacrm_state WHERE k = ?").get(k) || {}).v || ""; } catch { return ""; } };
  const setS = (k, v) => db.prepare("INSERT INTO wacrm_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, String(v));
  const key = () => String(process.env.WACRM_API_KEY || (getSetting && getSetting("wacrm_api_key")) || "").trim();
  const base = () => String(process.env.WACRM_API_BASE || BASE_DEFAULT).replace(/\/+$/, "");

  let calls = 0;
  async function api(path) {
    for (let a = 0; a < 7; a++) {
      calls++;
      const r = await fetchImpl(base() + path, { headers: { Authorization: "Bearer " + key(), Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
      if (r.status === 429 || r.status >= 500) { await sleep(Math.min(60000, 3000 * 2 ** a)); continue; }
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      if (!r.ok) throw new Error("WhatsApp CRM " + r.status + " on " + path.split("?")[0] + ": " + ((j && j.error && (j.error.message || j.error.code)) || t.slice(0, 120)));
      if (!j) throw new Error("WhatsApp CRM sent something that isn't JSON on " + path.split("?")[0]);
      return j;
    }
    throw new Error("WhatsApp CRM kept answering 429 (too many requests) on " + path.split("?")[0]);
  }
  const page = (path, cursor) => api(path + (path.includes("?") ? "&" : "?") + "limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));

  const upConv = db.prepare(`INSERT INTO wacrm_conversations (id, last_message_at, state, tags, country, seen_at, contact_id) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_message_at = excluded.last_message_at, state = excluded.state, tags = excluded.tags, country = excluded.country,
      seen_at = excluded.seen_at, contact_id = excluded.contact_id`);
  const upMsg = db.prepare(`INSERT INTO wacrm_messages (id, conversation_id, direction, sender_type, content_type, template_name, status, created_at, stop, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, stop = excluded.stop, synced_at = excluded.synced_at`);

  let running = null;
  async function sync() {
    if (running) return running;
    running = (async () => {
      if (!key()) return { ok: false, error: "not connected: set WACRM_API_KEY" };
      const t0 = Date.now(); calls = 0;
      const first = !getS("synced_at") || !getS("contact_ids_filled");
      const horizon = new Date(t0 - (first ? 21 : 3) * 86400000).toISOString();
      const open24 = new Date(t0 - 86400000).toISOString();
      try {
        const me = await api("/me");
        setS("account", ((me.data || {}).account || {}).name || "");
        // 1. conversations, newest first, back to the horizon
        const known = new Map(db.prepare("SELECT id, last_message_at FROM wacrm_conversations").all().map((r) => [r.id, r.last_message_at || ""]));
        const pending = new Set(db.prepare(`SELECT DISTINCT conversation_id c FROM wacrm_messages WHERE content_type = 'template' AND direction = 'outbound'
          AND created_at >= ? AND COALESCE(status, '') NOT IN ('read', 'failed')`).all(open24).map((r) => r.c));
        const todo = []; let cursor = null, pages = 0, listed = 0;
        const now = new Date().toISOString();
        for (;;) {
          const d = await page("/conversations", cursor); pages++;
          const rows = d.data || []; listed += rows.length;
          for (const c of rows) {
            const last = isoZ(c.last_message_at || c.updated_at || c.created_at);
            const ct = c.contact || {}, tags = (ct.tags || []).map((t) => String(t.name || "")).filter(Boolean);
            const state = tags.find((t) => STATE_TAG.test(t) && STATES[t]) || "";
            if (last < horizon && !pending.has(c.id)) continue;
            if (!known.has(c.id) || known.get(c.id) !== last || pending.has(c.id)) todo.push(c.id);
            upConv.run(c.id, last, state, JSON.stringify(tags), countryOf(ct.phone), now, String(c.contact_id || ct.id || ""));
          }
          cursor = d.meta && d.meta.next_cursor;
          const newest = rows.reduce((m, c) => { const t = isoZ(c.last_message_at || c.updated_at || c.created_at); return t > m ? t : m; }, "");
          if (!cursor || !rows.length || newest < horizon || pages >= 200) break;
        }
        // 2. their messages, 2 requests at a time
        let i = 0, msgs = 0;
        const worker = async () => {
          while (i < todo.length) {
            const id = todo[i++]; let cur = null;
            for (let p = 0; p < 20; p++) {
              const d = await page(`/conversations/${encodeURIComponent(id)}/messages`, cur);
              db.exec("BEGIN");
              try {
                for (const m of d.data || []) {
                  const inbound = m.direction === "inbound";
                  upMsg.run(m.id, id, m.direction || "", m.sender_type || "", m.content_type || "", m.template_name || "", m.status || "",
                    isoZ(m.created_at), inbound && STOP_RE.test(String(m.content_text || "")) ? 1 : 0, now);
                  msgs++;
                }
                db.exec("COMMIT");
              } catch (e) { db.exec("ROLLBACK"); throw e; }
              cur = d.meta && d.meta.next_cursor; if (!cur) break;
              await sleep(150);
            }
            await sleep(150);
          }
        };
        await Promise.all([worker(), worker()]);
        const out = { ok: true, listed, pages, fetched: todo.length, messages: msgs, calls, secs: Math.round((Date.now() - t0) / 1000) };
        setS("synced_at", new Date().toISOString()); setS("last_error", ""); setS("last_result", JSON.stringify(out)); setS("contact_ids_filled", "1");
        return out;
      } catch (e) {
        setS("last_error", e.message); setS("last_error_at", new Date().toISOString());
        log.error("[wacrm] sync failed:", e.message);
        return { ok: false, error: e.message };
      }
    })().finally(() => { running = null; });
    return running;
  }

  let timer = null;
  function start() {
    if (timer || !key()) return;
    setTimeout(() => sync().catch(() => {}), 30000);
    timer = setInterval(() => sync().catch(() => {}), EVERY_MS);
    if (timer.unref) timer.unref();
  }

  function status() {
    let n = {}; try { n = db.prepare("SELECT COUNT(*) msgs, COUNT(DISTINCT conversation_id) convs, MIN(created_at) first, MAX(created_at) last FROM wacrm_messages").get(); } catch {}
    let lr = null; try { lr = JSON.parse(getS("last_result") || "null"); } catch {}
    return { configured: !!key(), account: getS("account"), syncedAt: getS("synced_at"), lastError: getS("last_error"), lastErrorAt: getS("last_error_at"),
      lastResult: lr, syncing: !!running, rows: n };
  }

  function rates() {
    let r = null; try { r = JSON.parse((getSetting && getSetting("wacrm_rates")) || "null"); } catch {}
    const ok = (x) => typeof x === "number" && isFinite(x) && x >= 0 && x < 100;
    return { us: r && ok(r.us) ? r.us : DEFAULT_RATES.us, in: r && ok(r.in) ? r.in : DEFAULT_RATES.in, custom: !!r, defaults: DEFAULT_RATES };
  }

  /* The funnel for [since, until): template sends by status, replies and stops, per campaign (template + state),
     and what the delivered ones cost in rupees. */
  function summary(since, until, realOnly = true) {
    if (!key() && !getS("synced_at")) return null;
    const where = "m.created_at >= ? AND m.created_at < ?" + (realOnly ? " AND c.country = 'us'" : "");
    const rows = db.prepare(`SELECT m.direction, m.sender_type, m.content_type, m.template_name, m.status, m.stop, m.conversation_id, c.state, c.country
      FROM wacrm_messages m LEFT JOIN wacrm_conversations c ON c.id = m.conversation_id WHERE ${where}`).all(since, until);
    let hiddenIndia = 0;
    if (realOnly) try { hiddenIndia = db.prepare(`SELECT COUNT(*) n FROM wacrm_messages m JOIN wacrm_conversations c ON c.id = m.conversation_id
      WHERE m.created_at >= ? AND m.created_at < ? AND m.content_type = 'template' AND c.country <> 'us'`).get(since, until).n; } catch {}
    const R = rates(), rateOf = (country) => (country === "in" ? R.in : R.us);
    const blank = () => ({ sent: 0, failed: 0, delivered: 0, read: 0, waiting: 0, replied: 0, stops: 0, cost: 0 });
    const tot = blank(), camps = new Map(), repliedConv = new Set(), stopConv = new Set();
    const tplOf = new Map();   // conversation -> the campaign it belongs to (its template + state), for replies
    for (const r of rows) {
      if (r.direction === "outbound" && r.content_type === "template") {
        const k = (r.template_name || "?") + "|" + (r.state || "");
        const c = camps.get(k) || { template: r.template_name || "?", state: r.state || "", stateName: STATES[r.state] || "", ...blank() };
        for (const x of [c, tot]) {
          x.sent++;
          if (r.status === "failed") x.failed++;
          else if (r.status === "read") { x.delivered++; x.read++; x.cost += rateOf(r.country); }
          else if (r.status === "delivered") { x.delivered++; x.cost += rateOf(r.country); }
          else x.waiting++;
        }
        camps.set(k, c); tplOf.set(r.conversation_id, k);
      }
    }
    let aiReplies = 0;
    for (const r of rows) {
      if (r.direction === "inbound") {
        const k = tplOf.get(r.conversation_id), c = k && camps.get(k);
        if (!repliedConv.has(r.conversation_id)) { repliedConv.add(r.conversation_id); tot.replied++; if (c) c.replied++; }
        if (r.stop && !stopConv.has(r.conversation_id)) { stopConv.add(r.conversation_id); tot.stops++; if (c) c.stops++; }
      } else if (r.direction === "outbound" && r.content_type !== "template" && r.sender_type === "bot") aiReplies++;
    }
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
    const rs = (x) => Math.round(x * 100) / 100;
    return { ...tot, cost: rs(tot.cost), price: R, aiReplies, hiddenIndia, rates: { delivered: pct(tot.delivered, tot.sent), read: pct(tot.read, tot.delivered), replied: pct(tot.replied, tot.delivered) },
      campaigns: [...camps.values()].map((c) => ({ ...c, cost: rs(c.cost) })).sort((a, b) => b.sent - a.sent),
      syncedAt: getS("synced_at"), lastError: getS("last_error"), account: getS("account"), configured: !!key() };
  }

  /* ---- the WhatsApp panel: CRM funnel + what those people did on our pages, per campaign ---------------------- */
  const has = (t) => { try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t); } catch { return false; } };
  const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /* the contact id a visit's link carries: utm_content (or utm_term) = the CRM contact's id */
  const contactIdOf = (...vals) => { for (const v of vals) { const x = String(v || "").trim(); if (UUID.test(x)) return x.toLowerCase(); } return ""; };
  const names = new Map();   // contact id -> { name, at }
  async function namesFor(ids) {
    const out = {}, todo = [];
    for (const id of ids) { const n = names.get(id); if (n && Date.now() - n.at < 6 * 3600000) out[id] = n.name; else todo.push(id); }
    if (!key()) return out;
    let i = 0;
    const worker = async () => { while (i < Math.min(todo.length, 60)) { const id = todo[i++];
      try { const d = await api("/contacts/" + encodeURIComponent(id)); const nm = String(((d && d.data) || {}).name || "").trim(); names.set(id, { name: nm, at: Date.now() }); out[id] = nm; }
      catch (e) { if (/ 404 /.test(e.message)) names.set(id, { name: "", at: Date.now() }); } } };
    await Promise.all([worker(), worker()]);
    return out;
  }

  async function panel(q) {
    const R = resolveRange(q, Date.now()), real = q.get("all") !== "1";
    const iso = (t) => new Date(t).toISOString(), since = iso(R.since), until = iso(R.until);
    const crm = summary(since, until, real) || { sent: 0, failed: 0, delivered: 0, read: 0, waiting: 0, replied: 0, stops: 0, cost: 0, price: rates(), aiReplies: 0, hiddenIndia: 0, campaigns: [] };

    // which template each state got (most sends, then the latest), for visits that only tell us their state
    const tplByState = {};
    for (const r of all(`SELECT c.state, m.template_name t, COUNT(*) n, MAX(m.created_at) last FROM wacrm_messages m JOIN wacrm_conversations c ON c.id = m.conversation_id
        WHERE m.content_type = 'template' AND m.direction = 'outbound' AND c.state <> '' GROUP BY c.state, m.template_name ORDER BY n DESC, last DESC`))
      if (!tplByState[r.state]) tplByState[r.state] = r.t;
    const templates = new Set(all("SELECT DISTINCT template_name t FROM wacrm_messages WHERE template_name <> ''").map((r) => r.t));
    // contact id -> its state and the template it was sent (latest), for visits whose link names the contact
    const byContact = {};
    for (const r of all(`SELECT c.contact_id, c.state, (SELECT m.template_name FROM wacrm_messages m WHERE m.conversation_id = c.id AND m.content_type = 'template'
        ORDER BY m.created_at DESC LIMIT 1) t FROM wacrm_conversations c WHERE COALESCE(c.contact_id, '') <> ''`)) byContact[String(r.contact_id).toLowerCase()] = r;
    const match = (utmCampaign, utmSource, region, contactId) => {
      const ct = contactId && byContact[contactId];
      if (ct && ct.t) return { template: ct.t, state: ct.state || "", how: "contact" };
      const uc = String(utmCampaign || "").trim(), tagState = stateFromTag(utmSource), geoState = stateFromRegion(region);
      if (uc && templates.has(uc)) { const st = tagState || geoState; return { template: uc, state: st, how: "link" }; }
      if (tagState) return { template: tplByState[tagState] || "", state: tagState, how: "link" };
      if (geoState && tplByState[geoState]) return { template: tplByState[geoState], state: geoState, how: "state" };
      return { template: "", state: geoState, how: "" };
    };
    const hidden = { india: 0, bots: 0, tests: 0 };
    const isReal = (ua, us, cid, country) => {
      if (!real) return true;
      if (BOT.test(ua || "")) { hidden.bots++; return false; }
      if (TEST_TAG.test(us || "") || TEST_ID.test(cid || "")) { hidden.tests++; return false; }
      if (TEAM_COUNTRY.test(country || "")) { hidden.india++; return false; }
      return true;
    };

    // WhatsApp visits that started in the range
    const visits = [];
    if (has("visits")) for (const v of all(`SELECT session_id, first_seen, last_seen, max_scroll, page, ua, utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, referrer, geo_country, geo_region, geo_city, device
        FROM visits WHERE first_seen >= ? AND first_seen < ? ORDER BY first_seen DESC`, since, until)) {
      if (classifySource(v) !== "whatsapp") continue;
      if (!isReal(v.ua, v.utm_source, "", v.geo_country)) continue;
      const cid = contactIdOf(v.utm_content, v.utm_term);
      visits.push({ ...v, cid, m: match(v.utm_campaign, v.utm_source, v.geo_region, cid) });
    }
    // WhatsApp partner clicks in the range (the click's own tags, else its visit's)
    const isWaClick = (c) => c.source === "whatsapp" || c.partner_link === "b" ||
      classifySource({ utm_source: c.utm_source || c.v_src, utm_medium: c.v_med, detail: c.detail, page: c.landing || c.v_page, referrer: c.v_ref }) === "whatsapp";
    const clickSql = `SELECT c.created_at, c.click_id, c.session_id, c.detail, c.utm_source, c.utm_campaign, c.source, c.ua, c.partner_link, c.landing,
        v.utm_source v_src, v.utm_medium v_med, v.utm_campaign v_camp, v.utm_content v_content, v.utm_term v_term, v.page v_page, v.referrer v_ref, v.geo_country, v.geo_region, v.geo_city, v.device
      FROM ins_offer_clicks c LEFT JOIN visits v ON v.session_id = c.session_id AND c.session_id <> ''`;
    const clicks = [];
    if (has("ins_offer_clicks")) for (const c of all(clickSql + " WHERE c.created_at >= ? AND c.created_at < ? ORDER BY c.created_at DESC", since, until)) {
      if (!isWaClick(c) || !isReal(c.ua, c.utm_source || c.v_src, c.click_id, c.geo_country)) continue;
      clicks.push({ ...c, m: match(c.utm_campaign || c.v_camp, c.utm_source || c.v_src, c.geo_region, contactIdOf(c.v_content, c.v_term)) });
    }
    // sales (Spunkstats postbacks) in the range, tied to a WhatsApp click by our click id, or reported on the WhatsApp link b
    const sales = [];
    if (has("ins_conversions")) {
      const conv = all(`SELECT at, click_id, payout, raw, status FROM ins_conversions WHERE status <> 'rejected' AND at >= ? AND at < ?
        AND NOT (COALESCE(click_id, '') = '' AND COALESCE(network_click_id, '') = '' AND COALESCE(payout, 0) = 0)`, since, until);
      const ids = [...new Set(conv.map((x) => x.click_id).filter(Boolean))], byId = {};
      if (ids.length && has("ins_offer_clicks")) for (const c of all(clickSql + ` WHERE c.click_id IN (${ids.map(() => "?").join(",")})`, ...ids)) byId[c.click_id] = c;
      for (const x of conv) {
        let uc = ""; try { uc = String(JSON.parse(x.raw || "{}").utm_content || "").toLowerCase(); } catch {}
        const c = byId[x.click_id];
        if (c) { if (!isWaClick(c) || (real && (BOT.test(c.ua || "") || TEST_TAG.test(c.utm_source || c.v_src || "") || TEST_ID.test(c.click_id || "") || TEAM_COUNTRY.test(c.geo_country || "")))) continue;
          sales.push({ at: x.at, payout: Number(x.payout || 0), status: x.status, click_id: x.click_id, m: match(c.utm_campaign || c.v_camp, c.utm_source || c.v_src, c.geo_region, contactIdOf(c.v_content, c.v_term)) }); }
        else if (uc === "b") sales.push({ at: x.at, payout: Number(x.payout || 0), status: x.status, click_id: x.click_id || "", m: { template: "", state: "", how: "" } });
      }
    }

    // one row per campaign (template + state): CRM numbers + site numbers
    const rows = new Map();
    const keyOf = (t, s) => (t || "") + "|" + (s || "");
    for (const c of crm.campaigns) rows.set(keyOf(c.template, c.state), { ...c, visitors: 0, clicks: 0, sales: 0, payout: 0, byLink: 0, byState: 0 });
    const unmatched = { visitors: 0, clicks: 0, sales: 0, payout: 0 };
    const rowFor = (m) => {
      if (!m.template) return null;
      const k = keyOf(m.template, m.state);
      if (!rows.has(k)) rows.set(k, { template: m.template, state: m.state, stateName: STATES[m.state] || "", sent: 0, failed: 0, delivered: 0, read: 0, waiting: 0, replied: 0, stops: 0, cost: 0,
        visitors: 0, clicks: 0, sales: 0, payout: 0, byLink: 0, byState: 0 });
      return rows.get(k);
    };
    for (const v of visits) { const r = rowFor(v.m); if (r) { r.visitors++; r[v.m.how === "state" ? "byState" : "byLink"]++; } else unmatched.visitors++; }
    for (const c of clicks) { const r = rowFor(c.m); if (r) r.clicks++; else unmatched.clicks++; }
    for (const x of sales) { const r = rowFor(x.m); if (r) { r.sales++; r.payout += x.payout; } else { unmatched.sales++; unmatched.payout += x.payout; } }
    const campaigns = [...rows.values()].map((r) => ({ ...r, payout: Math.round(r.payout * 100) / 100 })).sort((a, b) => b.sent - a.sent || b.visitors - a.visitors);

    // each WhatsApp visit, newest first: when, where, which campaign (and how we know), did they tap, did it sell
    const clickBySid = {}; for (const c of clicks) if (c.session_id) (clickBySid[c.session_id] ||= []).push(c);
    const saleByClick = {}; for (const x of sales) if (x.click_id) saleByClick[x.click_id] = x;
    const nameOf = await namesFor([...new Set(visits.slice(0, 150).map((v) => v.cid).filter(Boolean))]);
    /* the heat map keeps phone and desktop taps apart by the visitor's screen, which can differ from the visit's device
       label (Miami, 2026-11-28: "desktop" visit, tap on the phone map), so each button opens the device and page that
       actually hold that visitor's taps (owner: "the USA clicks aren't visible in the heat maps") */
    /* most visitors who never tap still have a session recording: link it, with how long they stayed and how far they
       scrolled (owner, 2026-11-29: "these 5, why can't I see them in the heat map": 4 of the 5 never tapped) */
    const recBySid = {};
    if (has("replays")) {
      const sids = visits.slice(0, 150).map((v) => v.session_id).filter(Boolean);
      if (sids.length) for (const r of all(`SELECT sid, rid, t_first, t_last, started_at FROM replays WHERE sid IN (SELECT value FROM json_each(?)) ORDER BY started_at`, JSON.stringify(sids)))
        recBySid[r.sid] = { rid: r.rid, secs: r.t_first && r.t_last ? Math.max(0, Math.round((r.t_last - r.t_first) / 1000)) : 0 };
    }
    const tapsBySid = {};
    if (has("heat_clicks")) {
      const sids = visits.slice(0, 150).map((v) => v.session_id).filter(Boolean);
      if (sids.length) for (const r of all(`SELECT sid, dev, page, COUNT(*) n FROM heat_clicks WHERE sid IN (SELECT value FROM json_each(?)) GROUP BY sid, dev, page`, JSON.stringify(sids))) {
        const t = (tapsBySid[r.sid] ||= { n: 0, m: 0, d: 0, page: "", top: 0 }); t.n += r.n; t[r.dev === "d" ? "d" : "m"] += r.n;
        if (r.n > t.top) { t.top = r.n; t.page = String(r.page || "").split("?")[0]; }
      }
    }
    const each = visits.slice(0, 150).map((v) => {
      const cs = clickBySid[v.session_id] || [], sale = cs.map((c) => saleByClick[c.click_id]).find(Boolean);
      const tp = tapsBySid[v.session_id] || { n: 0, m: 0, d: 0, page: "" };
      const dev = tp.n ? (tp.d > tp.m ? "d" : "m") : (v.device === "desktop" ? "d" : "m");
      const rec = recBySid[v.session_id] || null;
      const stayed = v.last_seen && v.first_seen ? Math.max(0, Math.round((Date.parse(v.last_seen) - Date.parse(v.first_seen)) / 1000)) : null;
      return { sid: v.session_id || "", rid: rec && /^r[a-z0-9]{8,40}$/.test(rec.rid) ? rec.rid : "", recSecs: rec ? rec.secs : null,
        scroll: Math.max(0, Math.min(100, Number(v.max_scroll) || 0)), stayed, taps: tp.n, heatDev: dev, heatPage: tp.page || String(v.page || "").split("?")[0], at: v.first_seen, page: String(v.page || "").split("?")[0], where: [v.geo_city, v.geo_region].filter(Boolean).join(", ") || v.geo_country || "",
        device: v.device || (/Mobile|Android|iPhone/i.test(v.ua || "") ? "mobile" : "desktop"),
        // owner, 2026-11-29: "write whatsapp, not test_florida" - a campaign's own tag (test_<state>) shows as whatsapp
        tag: stateFromTag(v.utm_source) || /whatsapp|^wa$/i.test(v.utm_source || "") ? "whatsapp" : v.utm_source || "",
        template: v.m.template, state: v.m.state, stateName: STATES[v.m.state] || "", how: v.m.how,
        // the WhatsApp contact's name when the link carried their id (owner, 2026-11-29: "the name of the user who clicked")
        name: v.cid ? (nameOf[v.cid] || "") : "", known: !!v.cid,
        clicks: cs.length, age: cs.map((c) => (/^age /.test(c.detail || "") ? c.detail.slice(4) : "")).find(Boolean) || "",
        sale: sale ? { payout: sale.payout, status: sale.status } : null };
    });
    /* People who opened the HOME page with no tag, no referrer (owner, 2026-11-29: "the server hits from the USA
       yesterday"): on Nov 28, the first full WhatsApp day, 10 US phones did that against 0-1 a day before, and none went
       further. Not provable WhatsApp, so they are shown apart, next to the usual daily number. */
    const homeDirect = (() => {
      if (!has("visits")) return null;
      const q = (a, b) => all(`SELECT first_seen, ua, ip_type, geo_country FROM visits WHERE first_seen >= ? AND first_seen < ? AND (page = '/' OR page LIKE '/?%')
        AND COALESCE(utm_source, '') = '' AND COALESCE(fbclid, '') = '' AND COALESCE(referrer, '') = ''`, a, b)
        .filter((v) => !BOT.test(v.ua || "") && v.ip_type !== "datacenter" && /^(united states|us)$/i.test(v.geo_country || "")).length;
      const n = q(since, until), days = Math.max(1, Math.round((Date.parse(until) - Date.parse(since)) / 86400000));
      const before = q(new Date(Date.parse(since) - 7 * 86400000).toISOString(), since);
      return { n, usualPerDay: Math.round((before / 7) * 10) / 10, days };
    })();
    const sum = (k) => campaigns.reduce((n, r) => n + (r[k] || 0), 0);
    return {
      range: R.range, from: R.from, to: R.to, title: R.title, since, until, realOnly: real, hidden, crmHiddenIndia: crm.hiddenIndia || 0, homeDirect,
      price: crm.price,
      totals: { sent: crm.sent, failed: crm.failed, delivered: crm.delivered, read: crm.read, waiting: crm.waiting, replied: crm.replied, stops: crm.stops, aiReplies: crm.aiReplies, cost: crm.cost,
        visitors: visits.length, clicks: clicks.length, sales: sales.length, payout: Math.round(sales.reduce((n, x) => n + x.payout, 0) * 100) / 100,
        matchedByLink: sum("byLink"), matchedByState: sum("byState"), named: each.filter((v) => v.name).length,
        taps: each.reduce((n, v) => n + v.taps, 0), tapsPhone: Object.values(tapsBySid).reduce((n, t) => n + t.m, 0), tapsDesktop: Object.values(tapsBySid).reduce((n, t) => n + t.d, 0) },
      campaigns, unmatched: { ...unmatched, payout: Math.round(unmatched.payout * 100) / 100 }, visits: each, status: status(),
    };
  }

  /* Visitor ids of every real WhatsApp visitor (any day), for the heat map's "WhatsApp visitors" filter
     (owner, 2026-11-29: "a button to see the heat map of those who visited"). */
  function whatsappSids() {
    if (!has("visits")) return [];
    return all(`SELECT session_id, page, ua, utm_source, utm_medium, referrer, geo_country FROM visits WHERE COALESCE(session_id, '') <> '' AND (
        page LIKE '/your-%' OR LOWER(COALESCE(utm_source, '')) LIKE '%whatsapp%' OR LOWER(COALESCE(utm_source, '')) = 'wa' OR LOWER(COALESCE(utm_source, '')) LIKE 'test%'
        OR LOWER(COALESCE(utm_medium, '')) LIKE '%whatsapp%' OR LOWER(COALESCE(referrer, '')) LIKE '%whatsapp%' OR LOWER(COALESCE(referrer, '')) LIKE '%wa.me%')`)
      .filter((v) => classifySource(v) === "whatsapp" && !BOT.test(v.ua || "") && !TEST_TAG.test(v.utm_source || "") && !TEAM_COUNTRY.test(v.geo_country || ""))
      .map((v) => v.session_id);
  }

  /* ---- AI suggestions (owner, 2026-11-29: "an AI suggestion on how to make it better: we had no partner fills
     yesterday, how do we get more and what should change"). Gemini (the panel's gemini_api_key / strategist_model,
     as the Strategy page) gets this page's numbers, 7 days and 14 days of clicks and sales by source, each
     template's wording (the contact's name and any number scrubbed) and the /your-request page text, and answers
     with a ranked list of changes. Run on demand only; the last answer is kept in wacrm_state. ---- */
  const DIR = path.dirname(fileURLToPath(import.meta.url));
  let tplCache = { at: 0, map: {} };
  async function templateSamples() {
    if (Date.now() - tplCache.at < 6 * 3600000 && Object.keys(tplCache.map).length) return tplCache.map;
    const out = {};
    for (const r of all(`SELECT m.template_name t, MAX(m.conversation_id) c FROM wacrm_messages m WHERE m.content_type = 'template' AND m.template_name <> '' GROUP BY m.template_name`)) {
      try {
        const conv = ((await api("/conversations/" + encodeURIComponent(r.c))).data) || {};
        const msgs = ((await api("/conversations/" + encodeURIComponent(r.c) + "/messages?limit=100")).data) || [];
        const m = msgs.find((x) => x.content_type === "template" && x.template_name === r.t);
        let text = String((m && m.content_text) || "");
        const nm = String(((conv.contact || {}).name) || "").trim();
        for (const part of [nm, ...nm.split(/\s+/)].filter((x) => x && x.length > 1)) text = text.split(part).join("{name}");
        text = text.replace(/\+?\d[\d\s().-]{6,}\d/g, "{number}").replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "{email}");
        if (text) out[r.t] = text.slice(0, 700);
      } catch { /* a template we can't read is left out */ }
    }
    tplCache = { at: Date.now(), map: out };
    return out;
  }
  let pageCache = { at: 0, text: "" };
  function landingText() {
    if (pageCache.text && Date.now() - pageCache.at < 3600000) return pageCache.text;
    let t = "";
    try {
      t = readFileSync(path.join(DIR, "..", "your-request.html"), "utf8")
        .replace(/<!--[\s\S]*?-->/g, " ").replace(/<head[\s\S]*?<\/head>/i, " ").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ").replace(/&hellip;/g, "…").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&minus;/g, "−").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, " ").trim().slice(0, 1800);
    } catch {}
    pageCache = { at: Date.now(), text: t };
    return t;
  }
  /* partner clicks and sales by source, last 14 days (no India, bots or tests) */
  function bySource14() {
    const since = new Date(Date.now() - 14 * 86400000).toISOString(), out = {};
    if (!has("ins_offer_clicks")) return out;
    const rows = all(`SELECT c.click_id, c.source, c.utm_source, c.detail, c.landing, c.ua, c.partner_link, v.geo_country, v.page v_page, v.utm_medium v_med
      FROM ins_offer_clicks c LEFT JOIN visits v ON v.session_id = c.session_id AND c.session_id <> '' WHERE c.created_at >= ?`, since);
    const sold = new Set(has("ins_conversions") ? all("SELECT click_id FROM ins_conversions WHERE status <> 'rejected' AND click_id <> '' AND at >= ?", since).map((r) => r.click_id) : []);
    for (const c of rows) {
      if (BOT.test(c.ua || "") || TEST_TAG.test(c.utm_source || "") || TEST_ID.test(c.click_id || "") || TEAM_COUNTRY.test(c.geo_country || "")) continue;
      const src = c.source || classifySource({ utm_source: c.utm_source, utm_medium: c.v_med, detail: c.detail, page: c.landing || c.v_page });
      const o = (out[src] ||= { partnerClicks: 0, sales: 0 }); o.partnerClicks++; if (sold.has(c.click_id)) o.sales++;
    }
    return out;
  }
  const slim = (d) => ({ period: d.title, funnel: d.totals, costRupees: d.totals.cost, ratePerDeliveredMessageRupees: d.price && d.price.us,
    campaigns: (d.campaigns || []).map((c) => ({ template: c.template, state: c.stateName || c.state, sent: c.sent, failedNotOnWhatsApp: c.failed, delivered: c.delivered,
      read: c.read, replied: c.replied, stopRequests: c.stops, visitedOurPage: c.visitors, partnerClicks: c.clicks, sales: c.sales, costRupees: c.cost })),
    notMatchedToACampaign: d.unmatched,
    usPeopleOnHomePageWithNoLink: d.homeDirect ? { count: d.homeDirect.n, usualPerDay: d.homeDirect.usualPerDay, note: "untagged phones on the home page during the sends; probably contacts who looked us up instead of tapping the link; none went on" } : null });

  async function advise(q) {
    const g = { key: (getSetting && getSetting("gemini_api_key")) || process.env.GEMINI_API_KEY || "", model: (getSetting && getSetting("strategist_model")) || "gemini-3.5-flash" };
    if (!g.key) throw new Error("No Gemini key saved: add it in Settings (the same key the Strategy page uses).");
    const cur = await panel(q), week = await panel(new URLSearchParams("range=7"));
    const data = {
      business: "SmartRateFind (smartratefind.com), a US car-rate comparison site. Money comes only from partner fills: a visitor taps an age button, goes to the partner's form (Compare.com through Spunkstats, about $20 per finished form, 'pending' counts) and finishes it. WhatsApp contacts are US drivers on a lead list, messaged with Meta-approved UTILITY templates from the owner's own WhatsApp CRM; the link opens /your-request on our site.",
      thisPeriod: slim(cur), last7Days: slim(week),
      partnerClicksAndSalesBySourceLast14Days: bySource14(),
      templateWording: await templateSamples().catch(() => ({})),
      landingPageText_yourRequest: landingText(),
      facts: [
        "Until 2026-11-27 the partner was FastInsureRates; since then the main link is Compare.com (Spunkstats offer 1331). Every sale on Nov 21-23 (13) came from Facebook ads to /compare-auto-insurance, about 1 sale per 3 partner clicks.",
        "Meta bills a utility template only when delivered; a template Meta judges promotional is re-classed as MARKETING (about 7x the price) and can be paused for low quality / blocks.",
        "Real traffic excludes India (the owner's team), bots and the team's *_test links.",
      ],
    };
    const system = `You are a sharp growth analyst for a small US affiliate business. Read the JSON and say, plainly and specifically, why WhatsApp isn't turning into partner fills and what to change first. Use the numbers (quote them), keep each point short, and be honest when a sample is too small to judge. Rank changes by expected extra partner fills per rupee and per hour of work. Cover the whole path: the contact list (numbers not on WhatsApp, wrong state), the template (open, trust, click), our /your-request page (tap to the partner), the partner offer, and timing. The landing page text given already follows the word rule below; do not say it breaks it (template wording is separate). Rules: copy you suggest for our web pages must not use these words: insurance, insurer, insured, quote, quotes, premium, policy (except Privacy Policy), coverage, carrier, agent, broker, deductible, loan, credit; say compare, car rates, providers, plan, estimates. WhatsApp templates must stay transactional (utility) and truthful: never claim someone requested something they did not. Do not invent numbers. Reply as JSON only:
{"headline": "one sentence", "whats_happening": ["2-4 short points with numbers"], "actions": [{"title": "", "where": "WhatsApp list | WhatsApp template | Landing page | Partner offer | Meta ads | Timing | Tracking", "why": "", "how": "concrete steps or exact copy", "impact": "high | medium | low", "effort": "low | medium | high"}], "test_next": {"what": "", "measure": "", "how_long": ""}, "watch_out": ["0-3 short risks"]}
Give 4 to 6 actions, best first; every action names its "where".`;
    const out = await gemini({ key: g.key, model: g.model, system, contents: [{ role: "user", parts: [{ text: JSON.stringify(data) }] }], json: true, maxTokens: 2600 });
    const clean = {
      headline: String(out.headline || "").slice(0, 400),
      whats_happening: (Array.isArray(out.whats_happening) ? out.whats_happening : []).slice(0, 5).map((x) => String(x).slice(0, 400)),
      actions: (Array.isArray(out.actions) ? out.actions : []).slice(0, 7).map((a) => ({ title: String(a.title || "").slice(0, 160), where: String(a.where || "").slice(0, 40),
        why: String(a.why || "").slice(0, 600), how: String(a.how || "").slice(0, 1200), impact: String(a.impact || "").slice(0, 10), effort: String(a.effort || "").slice(0, 10) })),
      test_next: out.test_next && typeof out.test_next === "object" ? { what: String(out.test_next.what || "").slice(0, 500), measure: String(out.test_next.measure || "").slice(0, 300), how_long: String(out.test_next.how_long || "").slice(0, 120) } : null,
      watch_out: (Array.isArray(out.watch_out) ? out.watch_out : []).slice(0, 4).map((x) => String(x).slice(0, 300)),
    };
    const saved = { at: new Date().toISOString(), period: cur.title, range: cur.range, from: cur.from, to: cur.to, model: g.model, advice: clean };
    setS("advice", JSON.stringify(saved));
    return saved;
  }

  let adviceBusy = false;
  let PAGE = "";
  try { PAGE = withHeader(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "wacrm.html"), "utf8"), "whatsapp"); }
  catch (e) { log.error("[wacrm] page missing:", e.message); }

  async function handle(req, res, method, url) {
    const p = url.split("?")[0];
    if (p === "/admin/whatsapp" || p === "/admin/whatsapp/") {
      if (method !== "GET") return false;
      if (!isAuthed(req)) { res.writeHead(302, { Location: "/admin/login" }); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(PAGE || "WhatsApp panel page is missing"); return true;
    }
    if (p !== "/api/admin/wacrm" && p !== "/api/admin/wacrm/sync" && p !== "/api/admin/wacrm/rates" && p !== "/api/admin/whatsapp" && p !== "/api/admin/whatsapp/advice") return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
    if (method === "GET" && p === "/api/admin/whatsapp") {
      try { send(res, 200, await panel(new URLSearchParams(url.split("?")[1] || "")), { "Cache-Control": "no-store" }); }
      catch (e) { log.error("[wacrm] panel failed:", e.message); send(res, 500, { error: "Couldn't build the WhatsApp numbers: " + e.message }); }
      return true;
    }
    if (method === "GET" && p === "/api/admin/wacrm") { send(res, 200, status(), { "Cache-Control": "no-store" }); return true; }
    if (p === "/api/admin/whatsapp/advice") {
      if (method === "GET") { let a = null; try { a = JSON.parse(getS("advice") || "null"); } catch {} send(res, 200, { ok: true, saved: a }, { "Cache-Control": "no-store" }); return true; }
      if (method === "POST") {
        if (adviceBusy) { send(res, 409, { error: "Already working on suggestions, give it a few seconds." }); return true; }
        adviceBusy = true;
        try { send(res, 200, { ok: true, saved: await advise(new URLSearchParams(url.split("?")[1] || "")) }); }
        catch (e) { log.error("[wacrm] advice failed:", e.message); send(res, 502, { error: e.message }); }
        finally { adviceBusy = false; }
        return true;
      }
    }
    if (method === "POST" && p === "/api/admin/wacrm/rates") {
      let b = {}; try { b = JSON.parse(await new Promise((ok, no) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 1e4) req.destroy(); }); req.on("end", () => ok(d)); req.on("error", no); }) || "{}"); } catch {}
      if (b.reset) { if (setSetting) setSetting("wacrm_rates", ""); send(res, 200, { ok: true, price: rates() }); return true; }
      const us = Number(b.us), inr = Number(b.in), ok = (x) => isFinite(x) && x >= 0 && x < 100;
      if (!ok(us) || !ok(inr)) { send(res, 400, { error: "Rates must be rupees per message, between 0 and 100." }); return true; }
      if (!setSetting) { send(res, 500, { error: "settings aren't writable here" }); return true; }
      setSetting("wacrm_rates", JSON.stringify({ us: Math.round(us * 10000) / 10000, in: Math.round(inr * 10000) / 10000 }));
      send(res, 200, { ok: true, price: rates() }); return true;
    }
    if (method === "POST" && p === "/api/admin/wacrm/sync") { const out = await sync(); send(res, out.ok ? 200 : 502, { ...out, status: status() }); return true; }
    send(res, 405, { error: "method not allowed" }); return true;
  }

  return { start, sync, status, summary, handle, whatsappSids };
}
