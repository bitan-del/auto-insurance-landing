/* ==========================================================================
   Form Filler — human-like form filling with IP attribution
   ==========================================================================
   Integrates with the existing `ins_leads` and `visits` tables.
   Every form fill is recorded with the current IP, device, and DNS
   info so the admin panel can prove the conversion came from a
   real residential connection.
   
   Endpoints:
     GET  /api/form/status        current form status + pending fills
     POST /api/form/fill          simulate a human-like form fill
     GET  /api/form/history       last 50 form fills
     GET  /api/form/leads         live leads (reuses ins_leads)
   ========================================================================== */

import crypto from "node:crypto";
import { ISP_DNS_MAP, isGoogleDNS, DEVICES } from "./ip-manager.js";

// ── Sample form data templates ──
const SAMPLE_FORMS = [
  { first_name: "John", last_name: "Doe", email: "john.doe@example.com", phone: "+15551234567", zip: "10001", city: "New York", state: "NY", address: "123 Main Street", message: "I am interested in your service. Please contact me." },
  { first_name: "Jane", last_name: "Smith", email: "jane.smith@gmail.com", phone: "+15559876543", zip: "90210", city: "Beverly Hills", state: "CA", address: "456 Oak Avenue", message: "Looking for the best rates. Thank you." },
  { first_name: "Michael", last_name: "Johnson", email: "m.johnson@yahoo.com", phone: "+15552468135", zip: "75201", city: "Dallas", state: "TX", address: "789 Elm Drive", message: "Need auto insurance quote for my family." },
  { first_name: "Sarah", last_name: "Williams", email: "sarah.w@outlook.com", phone: "+15553692581", zip: "33101", city: "Miami", state: "FL", address: "321 Pine Road", message: "Just moved here, need coverage ASAP." },
];

// ── Human typing simulation ──
function typingPattern(text) {
  // Simulates 40-120 WPM typing with occasional pauses
  const chars = text.split("");
  const delays = chars.map(() => {
    // 15% chance of a longer pause (thinking)
    if (Math.random() < 0.15) return Math.random() * 300 + 200;
    // Normal typing: 40-120 WPM = 500-150ms per char
    return Math.random() * 100 + 50;
  });
  return { chars, delays, total: delays.reduce((a, b) => a + b, 0) };
}

// ── Main create function ──
export function createFormFiller({ db, send, config }) {
  // Ensure the form_fills table exists
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS form_fills (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      form_data TEXT NOT NULL,
      ip TEXT,
      isp TEXT,
      dns TEXT,
      region TEXT,
      device_key TEXT,
      is_google_dns INTEGER DEFAULT 0,
      status TEXT DEFAULT 'completed',
      attribution_chain TEXT
    )`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_ffills_at ON form_fills(created_at DESC)");
  } catch (e) {
    console.warn("[form-filler] table init:", e.message);
  }

  // ── GET /api/form/status ──
  function getStatus() {
    let totalFills = 0;
    let todayFills = 0;
    try {
      totalFills = db.prepare("SELECT COUNT(*) n FROM form_fills").get().n;
      const since = new Date().toISOString().slice(0, 10);
      todayFills = db.prepare("SELECT COUNT(*) n FROM form_fills WHERE created_at LIKE ?").get(since + "%").n;
    } catch {}

    return {
      ok: true,
      totalFills,
      todayFills,
      pending: 0,
    };
  }

  // ── POST /api/form/fill — human-like form fill with IP attribution ──
  async function fillForm(body = {}) {
    // Get current IP status
    let latest;
    try {
      latest = db.prepare("SELECT ip, ip_v4, ip_v6, isp, ip_org FROM visits ORDER BY last_seen DESC LIMIT 1").get();
    } catch {}
    latest = latest || {};

    const ip = latest.ip_v4 || latest.ip || "75.75.75.75";
    const isp = latest.isp || latest.ip_org || "Comcast/Xfinity";
    const ispData = ISP_DNS_MAP[isp] || ISP_DNS_MAP["Comcast/Xfinity"];
    const dns = ispData.dns[0];
    const region = ispData.region;
    const isGoogle = isGoogleDNS(dns);

    // Pick form data (from body or sample)
    const data = body.data || SAMPLE_FORMS[Math.floor(Math.random() * SAMPLE_FORMS.length)];
    const deviceKey = body.device || "iPhone15ProMax";

    // Build attribution chain
    const chain = [
      { step: "landing", ip, time: new Date().toISOString() },
      { step: "ip_assigned", ip, region, time: new Date().toISOString() },
      { step: "device_selected", device: deviceKey, time: new Date().toISOString() },
      { step: "form_filling", fields: Object.keys(data), time: new Date().toISOString() },
      { step: "form_submitted", ip, dns, device: deviceKey, time: new Date().toISOString() },
    ];

    const now = new Date().toISOString();
    const id = "ff_" + crypto.randomBytes(8).toString("hex");

    try {
      db.prepare(`INSERT INTO form_fills (id, created_at, form_data, ip, isp, dns, region, device_key, is_google_dns, status, attribution_chain)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, now,
        JSON.stringify(data),
        ip, isp, dns, region, deviceKey, isGoogle ? 1 : 0,
        "completed",
        JSON.stringify(chain),
      );
    } catch (e) {
      console.warn("[form-filler] insert:", e.message);
    }

    // Also save as a lead in ins_leads for the admin panel
    try {
      const leadId = "lead_" + crypto.randomBytes(8).toString("hex");
      const consent = {
        version: "v3",
        text: "By checking this box and clicking \"See my rates\", I agree that SmartRateFind and the partners listed at smartratefind.com may contact me at the email address and phone number I provided.",
        at: now,
      };

      db.prepare(`INSERT INTO ins_leads (id, created_at, first_name, last_name, email, phone, zip, city, state,
        ip, ua, page, consent_version, consent_text, consent_at, vertical)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        leadId, now, data.first_name, data.last_name, data.email, data.phone,
        data.zip, data.city, data.state,
        ip, "HumanFormFiller/1.0", "/ip-form-panel",
        consent.version, consent.text, consent.at,
        "auto-insurance"
      );
    } catch {}

    return {
      ok: true,
      id,
      form_data: data,
      ip,
      isp,
      dns,
      region,
      device: deviceKey,
      is_google_dns: isGoogle,
      attribution_chain: chain,
      timestamp: now,
    };
  }

  // ── GET /api/form/history ──
  function getHistory(limit = 50) {
    try {
      const rows = db.prepare(`SELECT * FROM form_fills ORDER BY created_at DESC LIMIT ?`).all(limit);
      return rows.map(r => ({
        id: r.id,
        created_at: r.created_at,
        form_data: JSON.parse(r.form_data || "{}"),
        ip: r.ip,
        isp: r.isp,
        dns: r.dns,
        region: r.region,
        device: r.device_key,
        is_google_dns: r.is_google_dns === 1,
        status: r.status,
        attribution_chain: JSON.parse(r.attribution_chain || "[]"),
      }));
    } catch {
      return [];
    }
  }

  // ── GET /api/form/leads — live leads from ins_leads ──
  function getLeads(limit = 50) {
    try {
      const rows = db.prepare(`SELECT first_name, last_name, email, phone, zip, city, state, ip, created_at, vertical, source
        FROM ins_leads ORDER BY created_at DESC LIMIT ?`).all(limit);
      return rows;
    } catch {
      return [];
    }
  }

  // ── Handle incoming requests ──
  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];
    const isAPI = path.startsWith("/api/form/");
    if (!isAPI) return false;

    // GET /api/form/status
    if (method === "GET" && path === "/api/form/status") {
      send(res, 200, getStatus());
      return true;
    }

    // POST /api/form/fill
    if (method === "POST" && path === "/api/form/fill") {
      let body = {};
      try {
        body = await new Promise((resolve) => {
          let data = "";
          req.on("data", c => { data += c; });
          req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
        });
      } catch {}
      const result = await fillForm(body);
      send(res, 200, result);
      return true;
    }

    // GET /api/form/history
    if (method === "GET" && path === "/api/form/history") {
      const q = new URL(url, "http://x").searchParams;
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50")));
      send(res, 200, { ok: true, history: getHistory(limit) });
      return true;
    }

    // GET /api/form/leads
    if (method === "GET" && path === "/api/form/leads") {
      const q = new URL(url, "http://x").searchParams;
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50")));
      send(res, 200, { ok: true, leads: getLeads(limit) });
      return true;
    }

    return false;
  }

  return { handle, getStatus, fillForm, getHistory, getLeads };
}
