/* ==========================================================================
   Auto Lead — admin dashboard overlay for simulating form fills
   ==========================================================================
   When an admin clicks "Auto Fill" on a lead:
   1. Shows IP finding animation + closest IP
   2. Opens device selection step  
   3. Pre-fills the lead's data into the form
   4. Simulates auto-fill in a VM box overlay
   5. Submits and tracks everything
   
   Endpoints:
     GET  /api/admin/auto-lead/status    current auto-lead state
     POST /api/admin/auto-lead/start     begin auto-fill flow
     POST /api/admin/auto-lead/fill      submit filled form
     GET  /api/admin/auto-lead/history   fill history
   ========================================================================== */

import crypto from "node:crypto";

const AUTO_LEAD_STATE = {
  active: false,
  leadId: null,
  ip: null,
  device: null,
  formId: null,
  startedAt: null,
  filledAt: null,
  submittedAt: null,
  steps: [],
};

export function createAutoLead({ db, send, config }) {
  // Ensure auto_leads table exists
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS auto_leads (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      lead_id TEXT,
      ip TEXT,
      device TEXT,
      form_data TEXT,
      status TEXT DEFAULT 'started',
      steps TEXT
    )`);
  } catch (e) {
    console.warn("[auto-lead] table init:", e.message);
  }

  // ── GET /api/admin/auto-lead/status ──
  function getStatus() {
    return {
      ok: true,
      active: AUTO_LEAD_STATE.active,
      leadId: AUTO_LEAD_STATE.leadId,
      ip: AUTO_LEAD_STATE.ip,
      device: AUTO_LEAD_STATE.device,
      startedAt: AUTO_LEAD_STATE.startedAt,
      filledAt: AUTO_LEAD_STATE.filledAt,
      submittedAt: AUTO_LEAD_STATE.submittedAt,
      steps: AUTO_LEAD_STATE.steps,
    };
  }

  // ── POST /api/admin/auto-lead/start ──
  async function startFlow(leadId = null) {
    // Find closest IP from visits
    let latestVisit = null;
    try {
      latestVisit = db.prepare(
        "SELECT ip, ip_v4, ip_v6, isp, ip_org FROM visits ORDER BY last_seen DESC LIMIT 1"
      ).get();
    } catch {}
    
    const ip = (latestVisit && (latestVisit.ip_v4 || latestVisit.ip)) || "75.75.75.75";
    const isp = (latestVisit && latestVisit.isp) || "Comcast/Xfinity";
    
    AUTO_LEAD_STATE.active = true;
    AUTO_LEAD_STATE.leadId = leadId;
    AUTO_LEAD_STATE.ip = ip;
    AUTO_LEAD_STATE.startedAt = new Date().toISOString();
    AUTO_LEAD_STATE.steps = ["ip_found"];
    
    return {
      ok: true,
      ip,
      isp,
      leadId,
      steps: ["ip_found"],
    };
  }

  // ── POST /api/admin/auto-lead/device ──
  function selectDevice(deviceKey) {
    AUTO_LEAD_STATE.device = deviceKey;
    AUTO_LEAD_STATE.steps.push("device_selected");
    
    return {
      ok: true,
      device: deviceKey,
      steps: AUTO_LEAD_STATE.steps,
    };
  }

  // ── POST /api/admin/auto-lead/fill ──
  async function fillForm(leadData) {
    AUTO_LEAD_STATE.formId = "ff_" + crypto.randomBytes(8).toString("hex");
    AUTO_LEAD_STATE.filledAt = new Date().toISOString();
    AUTO_LEAD_STATE.steps.push("form_filled");
    
    // Save to form_fills table
    try {
      db.prepare(`INSERT INTO form_fills (id, created_at, form_data, ip, isp, dns, region, device_key, is_google_dns, status, attribution_chain)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        AUTO_LEAD_STATE.formId,
        AUTO_LEAD_STATE.filledAt,
        JSON.stringify(leadData || {}),
        AUTO_LEAD_STATE.ip,
        AUTO_LEAD_STATE.isp || "Comcast/Xfinity",
        "75.75.75.75",
        "US-East",
        AUTO_LEAD_STATE.device || "iPhone15ProMax",
        0,
        "completed",
        JSON.stringify(AUTO_LEAD_STATE.steps),
      );
    } catch (e) {
      console.warn("[auto-lead] insert:", e.message);
    }
    
    return {
      ok: true,
      formId: AUTO_LEAD_STATE.formId,
      steps: AUTO_LEAD_STATE.steps,
    };
  }

  // ── POST /api/admin/auto-lead/submit ──
  async function submitForm() {
    AUTO_LEAD_STATE.submittedAt = new Date().toISOString();
    AUTO_LEAD_STATE.steps.push("form_submitted");
    AUTO_LEAD_STATE.active = false;
    
    return {
      ok: true,
      steps: AUTO_LEAD_STATE.steps,
      timestamp: AUTO_LEAD_STATE.submittedAt,
    };
  }

  // ── GET /api/admin/auto-lead/history ──
  function getHistory(limit = 20) {
    try {
      const rows = db.prepare(
        `SELECT * FROM auto_leads ORDER BY created_at DESC LIMIT ?`
      ).all(limit);
      return rows.map(r => ({
        id: r.id,
        created_at: r.created_at,
        lead_id: r.lead_id,
        ip: r.ip,
        device: r.device,
        form_data: JSON.parse(r.form_data || "{}"),
        status: r.status,
        steps: JSON.parse(r.steps || "[]"),
      }));
    } catch {
      return [];
    }
  }

  // ── Handle incoming requests ──
  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];
    const isAPI = path.startsWith("/api/admin/auto-lead/");
    if (!isAPI) return false;

    // GET /api/admin/auto-lead/status
    if (method === "GET" && path === "/api/admin/auto-lead/status") {
      send(res, 200, getStatus());
      return true;
    }

    // POST /api/admin/auto-lead/start
    if (method === "POST" && path === "/api/admin/auto-lead/start") {
      let body = {};
      try {
        body = await new Promise((resolve) => {
          let data = "";
          req.on("data", c => { data += c; });
          req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
        });
      } catch {}
      const result = await startFlow(body.leadId);
      send(res, 200, result);
      return true;
    }

    // POST /api/admin/auto-lead/device
    if (method === "POST" && path === "/api/admin/auto-lead/device") {
      let body = {};
      try {
        body = await new Promise((resolve) => {
          let data = "";
          req.on("data", c => { data += c; });
          req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
        });
      } catch {}
      const result = selectDevice(body.device);
      send(res, 200, result);
      return true;
    }

    // POST /api/admin/auto-lead/fill
    if (method === "POST" && path === "/api/admin/auto-lead/fill") {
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

    // POST /api/admin/auto-lead/submit
    if (method === "POST" && path === "/api/admin/auto-lead/submit") {
      let body = {};
      try {
        body = await new Promise((resolve) => {
          let data = "";
          req.on("data", c => { data += c; });
          req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
        });
      } catch {}
      const result = await submitForm();
      send(res, 200, result);
      return true;
    }

    return false;
  }

  return { handle, getStatus, startFlow, selectDevice, fillForm, submitForm, getHistory };
}
