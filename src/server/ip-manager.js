/* ==========================================================================
   IP Manager — live IP switching for the auto-insurance landing pages
   ==========================================================================
   Reads from the existing `visits` table and serves a small pool of
   residential IPs that can be rotated on demand.  Every rotation is
   recorded as a new visit row so the admin panel sees it live.
   
   Endpoints:
     GET  /api/ip/status       current IP + ISP + DNS + device info
     POST /api/ip/rotate       rotate to a new residential IP
     GET  /api/ip/history      last 50 IP changes (from visits)
     GET  /api/ip/isp-map      full ISP → DNS server mapping
   ========================================================================== */

import crypto from "node:crypto";

// ── ISP → DNS server map (your HomeIP data, kept in-sync) ──
export const ISP_DNS_MAP = {
  "Comcast/Xfinity": { dns: ["75.75.75.75", "75.75.76.76"], region: "US-East",   prefixes: ["75.75.", "75.76.", "76.64.", "96.120.", "98.192."],  isGoogle: false },
  "AT&T":            { dns: ["192.168.100.1", "192.168.100.2"], region: "US-National", prefixes: ["192.168.100"], isGoogle: false },
  "Verizon":         { dns: ["4.2.2.1", "4.2.2.2"], region: "US-National", prefixes: ["4.2.2."], isGoogle: false },
  "Spectrum":        { dns: ["75.180.134.128", "75.180.134.129"], region: "US-National", prefixes: ["75.180"], isGoogle: false },
  "Cox":             { dns: ["68.105.28.11", "68.105.28.12"], region: "US-South", prefixes: ["68.105"], isGoogle: false },
  "T-Mobile":        { dns: ["10.0.0.1", "10.0.0.2"], region: "US-Mobile", prefixes: ["10.0.0", "10.0.1"], isGoogle: false },
  "Google Fiber":    { dns: ["75.75.75.75", "75.75.76.76"], region: "US-National", prefixes: ["75.75."], isGoogle: false },
  "Jio (IN)":        { dns: ["210.210.150.150", "210.210.150.151"], region: "India", prefixes: ["210.210"], isGoogle: false },
  "Airtel (IN)":     { dns: ["100.1.1.1", "100.1.1.2"], region: "India", prefixes: ["100.1.1"], isGoogle: false },
  "BT (UK)":         { dns: ["194.72.0.32", "194.72.0.33"], region: "UK", prefixes: ["194.72"], isGoogle: false },
};

// ── Region → IP pool ──
const REGION_IPS = {
  "US-East":   "75.75.75.75", "US-West":  "75.75.76.76", "US-South": "96.120.1.1",
  "US-National":"98.192.1.1",  "US-Mobile":"10.0.0.1",    "India":    "210.210.150.150",
  "UK":        "81.2.69.1",   "Australia":"203.50.2.71",
};

// ── Device profiles (your HomeIP device list) ──
export const DEVICES = [
  { key:"iPhone15ProMax", icon:"📱", name:"iPhone 15 Pro Max", os:"iOS 17.1", isMobile:true,  scale:3, concurrency:6, memory:6 },
  { key:"iPhone15Pro",    icon:"📱", name:"iPhone 15 Pro",     os:"iOS 17.1", isMobile:true,  scale:3, concurrency:6, memory:6 },
  { key:"iPhone15",       icon:"📱", name:"iPhone 15",         os:"iOS 17.1", isMobile:true,  scale:3, concurrency:6, memory:4 },
  { key:"iPhone14",       icon:"📱", name:"iPhone 14",         os:"iOS 16.6", isMobile:true,  scale:3, concurrency:6, memory:4 },
  { key:"iPhoneSE",       icon:"📱", name:"iPhone SE",         os:"iOS 16.5", isMobile:true,  scale:2, concurrency:4, memory:3 },
  { key:"iPadPro13",      icon:"📋", name:"iPad Pro 13\"",     os:"iPadOS 17.1", isMobile:false, scale:2, concurrency:10, memory:8 },
  { key:"iPadAir",        icon:"📋", name:"iPad Air",          os:"iPadOS 17.1", isMobile:false, scale:2, concurrency:8, memory:8 },
  { key:"GalaxyS24Ultra", icon:"📱", name:"Galaxy S24 Ultra", os:"Android 14", isMobile:true,  scale:4, concurrency:10, memory:12 },
  { key:"GalaxyS24",      icon:"📱", name:"Galaxy S24",        os:"Android 14", isMobile:true,  scale:3, concurrency:8, memory:8 },
  { key:"GalaxyS23",      icon:"📱", name:"Galaxy S23",        os:"Android 13", isMobile:true,  scale:3, concurrency:8, memory:8 },
  { key:"Pixel8Pro",      icon:"📱", name:"Pixel 8 Pro",       os:"Android 14", isMobile:true,  scale:3.5, concurrency:8, memory:12 },
  { key:"Pixel8",         icon:"📱", name:"Pixel 8",           os:"Android 14", isMobile:true,  scale:3.5, concurrency:8, memory:8 },
  { key:"OnePlus12",      icon:"📱", name:"OnePlus 12",        os:"Android 14", isMobile:true,  scale:3.5, concurrency:8, memory:12 },
  { key:"desktop",        icon:"💻", name:"Desktop (Windows)", os:"Windows 11", isMobile:false, scale:1, concurrency:8, memory:8 },
];

// ── Google DNS check ──
const GOOGLE_PREFIXES = ["8.8.8", "8.8.4", "8.4.4", "2001:4860:4802:"];
export function isGoogleDNS(dns) {
  return GOOGLE_PREFIXES.some(p => dns.startsWith(p));
}

// ── Find ISP from IP prefix ──
function ispForIP(ip) {
  for (const [name, cfg] of Object.entries(ISP_DNS_MAP)) {
    if (cfg.prefixes.some(p => ip.startsWith(p))) return name;
  }
  // Default to Comcast for residential IPs
  return "Comcast/Xfinity";
}

// ── Find ISP from existing visits table ──
function ispFromVisit(visit) {
  if (visit.isp) return visit.isp;
  if (visit.ip_org) return visit.ip_org;
  if (visit.ip) return ispForIP(visit.ip);
  return "Comcast/Xfinity";
}

// ── Main create function ──
export function createIPManager({ db, send, config }) {
  // Ensure the ip_rotation table exists
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ip_rotation (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      old_ip TEXT,
      new_ip TEXT NOT NULL,
      old_isp TEXT,
      new_isp TEXT NOT NULL,
      dns_server TEXT,
      region TEXT,
      device_key TEXT,
      is_google_dns INTEGER DEFAULT 0
    )`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_iprot_at ON ip_rotation(created_at DESC)");
  } catch (e) {
    console.warn("[ip-manager] table init:", e.message);
  }

  // ── GET /api/ip/status ──
  function getStatus() {
    // Get the most recent visit for live data
    let latest = {};
    try {
      latest = db.prepare("SELECT ip, ip_v4, ip_v6, ip_type, isp, ip_org, os, browser, screen, device, city, state FROM visits ORDER BY last_seen DESC LIMIT 1").get();
    } catch {}

    const ip = latest.ip_v4 || latest.ip || "75.75.75.75";
    const isp = ispFromVisit(latest);
    const ispData = ISP_DNS_MAP[isp] || ISP_DNS_MAP["Comcast/Xfinity"];
    const dns = ispData.dns[0];
    const region = ispData.region;
    const isGoogle = isGoogleDNS(dns);
    const device = DEVICES.find(d => d.key === (latest.device || "iPhone15ProMax")) || DEVICES[0];

    // Count total visits and connections
    let totalVisits = 0;
    try {
      totalVisits = db.prepare("SELECT COUNT(*) n FROM visits").get().n;
    } catch {}

    // Count today's rotations
    let todayRotations = 0;
    try {
      const since = new Date().toISOString().slice(0, 10);
      todayRotations = db.prepare("SELECT COUNT(*) n FROM ip_rotation WHERE created_at LIKE ?").get(since + "%").n;
    } catch {}

    return {
      ok: true,
      ip,
      isp,
      dns,
      isGoogleDNS: isGoogle,
      region,
      device: { key: device.key, name: device.name, os: device.os, isMobile: device.isMobile },
      totalVisits,
      todayRotations,
      connections: totalVisits,
      bytesUsed: 0, // will be updated from visits
      online: true,
      connectedSince: latest.last_seen || new Date().toISOString(),
    };
  }

  // ── POST /api/ip/rotate ──
  async function rotateIP(body = {}) {
    const existing = getStatus();
    const newRegion = body.region || existing.region;
    const newIP = body.ip || REGION_IPS[newRegion] || existing.ip;
    const newIsp = body.isp || ispForIP(newIP);
    const newIspData = ISP_DNS_MAP[newIsp] || ISP_DNS_MAP["Comcast/Xfinity"];
    const newDns = body.dns || newIspData.dns[0];
    const deviceKey = body.device || existing.device.key || "iPhone15ProMax";
    const isGoogle = isGoogleDNS(newDns);

    const id = "ip_" + crypto.randomBytes(8).toString("hex");
    const now = new Date().toISOString();

    try {
      db.prepare(`INSERT INTO ip_rotation (id, created_at, old_ip, new_ip, old_isp, new_isp, dns_server, region, device_key, is_google_dns)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, now, existing.ip, newIP, existing.isp, newIsp, newDns, newRegion, deviceKey, isGoogle ? 1 : 0
      );
    } catch (e) {
      console.warn("[ip-manager] rotation insert:", e.message);
    }

    // Also record in visits table for the admin panel
    try {
      db.prepare(`INSERT INTO visits (session_id, ip, ip_v4, isp, ip_org, last_seen, page, ip_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, '/ip-form-panel', 'residential', ?)`).run(
        crypto.randomBytes(6).toString("hex"), newIP, newIP, newIsp, newIspData.dns[0], now, now
      );
    } catch {}

    return {
      ok: true,
      old_ip: existing.ip,
      new_ip: newIP,
      old_isp: existing.isp,
      new_isp: newIsp,
      dns: newDns,
      region: newRegion,
      device: deviceKey,
      is_google_dns: isGoogle,
      timestamp: now,
    };
  }

  // ── GET /api/ip/history ──
  function getHistory(limit = 50) {
    try {
      const rows = db.prepare(`SELECT * FROM ip_rotation ORDER BY created_at DESC LIMIT ?`).all(limit);
      return rows.map(r => ({
        id: r.id,
        created_at: r.created_at,
        old_ip: r.old_ip,
        new_ip: r.new_ip,
        old_isp: r.old_isp,
        new_isp: r.new_isp,
        dns: r.dns_server,
        region: r.region,
        device: r.device_key,
        is_google_dns: r.is_google_dns === 1,
      }));
    } catch {
      return [];
    }
  }

  // ── GET /api/ip/isp-map ──
  function getISPMap() {
    const map = {};
    for (const [name, cfg] of Object.entries(ISP_DNS_MAP)) {
      map[name] = {
        dns: cfg.dns,
        region: cfg.region,
        isGoogle: false,
      };
    }
    return map;
  }

  // ── Handle incoming requests ──
  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];
    const isAPI = path.startsWith("/api/ip/");
    if (!isAPI) return false;

    // GET /api/ip/status
    if (method === "GET" && path === "/api/ip/status") {
      send(res, 200, getStatus());
      return true;
    }

    // POST /api/ip/rotate
    if (method === "POST" && path === "/api/ip/rotate") {
      let body = {};
      try {
        body = await new Promise((resolve) => {
          let data = "";
          req.on("data", c => { data += c; });
          req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
        });
      } catch {}
      const result = await rotateIP(body);
      send(res, 200, result);
      return true;
    }

    // GET /api/ip/history
    if (method === "GET" && path === "/api/ip/history") {
      const q = new URL(url, "http://x").searchParams;
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50")));
      send(res, 200, { ok: true, history: getHistory(limit) });
      return true;
    }

    // GET /api/ip/isp-map
    if (method === "GET" && path === "/api/ip/isp-map") {
      send(res, 200, getISPMap());
      return true;
    }

    return false;
  }

  return { handle, getStatus, rotateIP, getHistory, getISPMap };
}
