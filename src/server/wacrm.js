/* WhatsApp CRM (owner's own platform, waba.outreach-pro.in) connected to Ferrum (owner, 2026-11-29: "I made an API
 * for my platform, connect it with Ferrum"). The CRM sends the WhatsApp campaigns ("Test Campaign N/.../Florida": one
 * template per campaign, contacts tagged with their state). Its public REST API (/api/v1, Bearer key) has no campaign
 * stats, so Ferrum reads conversations and their messages and keeps one row per message: direction, template, status
 * (sent / delivered / read / failed), when, the contact's state tag and country. No names, phones, emails or message
 * text are stored; an inbound reply only keeps a "stop" flag (STOP / unsubscribe / wrong number ...).
 *
 *   key   WACRM_API_KEY in the server .env (or the wacrm_api_key setting); base WACRM_API_BASE (default below)
 *   sync  every 15 min: list conversations newest first back to the last 3 days (21 on the first run), then fetch the
 *         messages of conversations that are new, have a newer last message, or still have a template that is only
 *         "sent"/"delivered" from the last 24 h (a status that can still move to read / failed). 2 requests at a time:
 *         8 at a time got HTTP 429 on 2026-11-29.
 *   GET  /api/admin/wacrm         connection status, last sync, row counts
 *   POST /api/admin/wacrm/sync    sync now
 *   summary(since, until, real)   funnel for Admin Home (affiliate-home.js): real = US (+1) contacts only, like Home
 *                                 leaves India out as the team.
 */
const BASE_DEFAULT = "https://waba.outreach-pro.in/api/v1";
const EVERY_MS = 20 * 60000;
const STOP_RE = /\b(stop|unsubscribe|remove me|don'?t (text|message)|wrong number|not interested)\b/i;
const FINAL = new Set(["read", "failed"]);
const STATE_TAG = /^[A-Z]{2}$/;
const STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska",
  NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio",
  OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas",
  UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "Washington DC" };

const countryOf = (phone) => { const p = String(phone || "").replace(/[^\d+]/g, ""); return /^\+?1\d{10}$/.test(p) ? "us" : /^\+?91\d{10}$/.test(p) ? "in" : p ? "other" : ""; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* the CRM sends "2026-11-28T19:28:16.950523+00:00"; Ferrum compares ISO "...Z" strings, so store that form */
const isoZ = (t) => { const d = new Date(t || ""); return isNaN(d) ? "" : d.toISOString(); };

export function createWaCrm({ db, getSetting, isAuthed, send, fetchImpl = fetch, log = console }) {
  db.exec(`CREATE TABLE IF NOT EXISTS wacrm_conversations (id TEXT PRIMARY KEY, last_message_at TEXT, state TEXT, tags TEXT, country TEXT, seen_at TEXT);
    CREATE TABLE IF NOT EXISTS wacrm_messages (id TEXT PRIMARY KEY, conversation_id TEXT, direction TEXT, sender_type TEXT, content_type TEXT,
      template_name TEXT, status TEXT, created_at TEXT, stop INTEGER DEFAULT 0, synced_at TEXT);
    CREATE INDEX IF NOT EXISTS wacrm_messages_at ON wacrm_messages(created_at);
    CREATE INDEX IF NOT EXISTS wacrm_messages_conv ON wacrm_messages(conversation_id);
    CREATE TABLE IF NOT EXISTS wacrm_state (k TEXT PRIMARY KEY, v TEXT);`);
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

  const upConv = db.prepare(`INSERT INTO wacrm_conversations (id, last_message_at, state, tags, country, seen_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_message_at = excluded.last_message_at, state = excluded.state, tags = excluded.tags, country = excluded.country, seen_at = excluded.seen_at`);
  const upMsg = db.prepare(`INSERT INTO wacrm_messages (id, conversation_id, direction, sender_type, content_type, template_name, status, created_at, stop, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, stop = excluded.stop, synced_at = excluded.synced_at`);

  let running = null;
  async function sync() {
    if (running) return running;
    running = (async () => {
      if (!key()) return { ok: false, error: "not connected: set WACRM_API_KEY" };
      const t0 = Date.now(); calls = 0;
      const first = !getS("synced_at");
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
            upConv.run(c.id, last, state, JSON.stringify(tags), countryOf(ct.phone), now);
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
        setS("synced_at", new Date().toISOString()); setS("last_error", ""); setS("last_result", JSON.stringify(out));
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

  /* The funnel for [since, until): template sends by status, replies and stops, per campaign (template + state). */
  function summary(since, until, realOnly = true) {
    if (!key() && !getS("synced_at")) return null;
    const where = "m.created_at >= ? AND m.created_at < ?" + (realOnly ? " AND c.country = 'us'" : "");
    const rows = db.prepare(`SELECT m.direction, m.sender_type, m.content_type, m.template_name, m.status, m.stop, m.conversation_id, c.state, c.country
      FROM wacrm_messages m LEFT JOIN wacrm_conversations c ON c.id = m.conversation_id WHERE ${where}`).all(since, until);
    let hiddenIndia = 0;
    if (realOnly) try { hiddenIndia = db.prepare(`SELECT COUNT(*) n FROM wacrm_messages m JOIN wacrm_conversations c ON c.id = m.conversation_id
      WHERE m.created_at >= ? AND m.created_at < ? AND m.content_type = 'template' AND c.country <> 'us'`).get(since, until).n; } catch {}
    const blank = () => ({ sent: 0, failed: 0, delivered: 0, read: 0, waiting: 0, replied: 0, stops: 0 });
    const tot = blank(), camps = new Map(), repliedConv = new Set(), stopConv = new Set();
    const tplOf = new Map();   // conversation -> the campaign it belongs to (its template + state), for replies
    for (const r of rows) {
      if (r.direction === "outbound" && r.content_type === "template") {
        const k = (r.template_name || "?") + "|" + (r.state || "");
        const c = camps.get(k) || { template: r.template_name || "?", state: r.state || "", stateName: STATES[r.state] || "", ...blank() };
        for (const x of [c, tot]) {
          x.sent++;
          if (r.status === "failed") x.failed++;
          else if (r.status === "read") { x.delivered++; x.read++; }
          else if (r.status === "delivered") x.delivered++;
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
    return { ...tot, aiReplies, hiddenIndia, rates: { delivered: pct(tot.delivered, tot.sent), read: pct(tot.read, tot.delivered), replied: pct(tot.replied, tot.delivered) },
      campaigns: [...camps.values()].sort((a, b) => b.sent - a.sent),
      syncedAt: getS("synced_at"), lastError: getS("last_error"), account: getS("account"), configured: !!key() };
  }

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (path !== "/api/admin/wacrm" && path !== "/api/admin/wacrm/sync") return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
    if (method === "GET" && path === "/api/admin/wacrm") { send(res, 200, status(), { "Cache-Control": "no-store" }); return true; }
    if (method === "POST" && path === "/api/admin/wacrm/sync") { const out = await sync(); send(res, out.ok ? 200 : 502, { ...out, status: status() }); return true; }
    send(res, 405, { error: "method not allowed" }); return true;
  }

  return { start, sync, status, summary, handle };
}
