#!/usr/bin/env node
/**
 * Nutriherbs Analytics MCP server.
 *
 * Exposes the Nutriherbs admin analytics + orders data as MCP tools over stdio,
 * so Claude (Desktop / Code) and other MCP clients can pull EVERYTHING the
 * admin Analytics dashboard shows — totals, conversion funnel, segments,
 * visitor flow, drop-offs, sources, locations/tiers, devices, per-visitor
 * journeys — plus the raw orders/leads table and live settings.
 *
 * This client is READ-ONLY: it only performs GET requests against the admin
 * API. It cannot place orders, edit pages, or change settings.
 *
 * Configuration (environment variables):
 *   NUTRI_BASE       Base URL of the Nutriherbs server.
 *                    Default: https://first.try.nutriherbs.in
 *   NUTRI_ADMIN_KEY  Required. Sent as the `X-Admin-Key` header (the site
 *                    admin password). Keep this secret.
 *
 * REST contract (the live admin API this is built against):
 *   GET {BASE}/api/admin/analytics?days=N&page=<path|all>
 *   GET {BASE}/api/admin/data                      (orders/leads + stats)
 *   GET {BASE}/api/admin/settings                  (config status, no secrets)
 *   GET {BASE}/api/admin/visit?sid=<session id>    (one visitor's full journey)
 *   GET {BASE}/api/admin/pages                     (landing pages / dropdown)
 * All requests send header `X-Admin-Key: <key>`.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE = (process.env.NUTRI_BASE || "http://localhost:4000").replace(/\/+$/, "");
const ADMIN_KEY = process.env.NUTRI_ADMIN_KEY;

if (!ADMIN_KEY) {
  process.stderr.write(
    "[nutriherbs-analytics-mcp] FATAL: NUTRI_ADMIN_KEY is not set. " +
      "Set it to the site admin password (the X-Admin-Key value) and restart.\n"
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// HTTP helper — never throws; returns { ok, status?, data?, error? }
// ---------------------------------------------------------------------------

async function apiGet(path) {
  const url = `${BASE}${path}`;
  let res;
  try {
    res = await fetch(url, { method: "GET", headers: { "X-Admin-Key": ADMIN_KEY } });
  } catch (err) {
    return { ok: false, error: `Network error calling GET ${url}: ${err?.message || String(err)}` };
  }
  const raw = await res.text().catch(() => "");
  let data;
  if (raw) { try { data = JSON.parse(raw); } catch { data = raw; } }
  if (!res.ok) {
    const detail = typeof data === "string" ? data : data ? JSON.stringify(data) : res.statusText;
    return { ok: false, status: res.status, data, error: `GET ${url} failed with HTTP ${res.status}: ${detail || "(no body)"}` };
  }
  return { ok: true, status: res.status, data };
}

const textResult = (text) => ({ content: [{ type: "text", text }] });
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });
const pretty = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

// ---------------------------------------------------------------------------
// MCP server + tools
// ---------------------------------------------------------------------------

const server = new McpServer({ name: "nutriherbs-analytics-mcp", version: "1.0.0" });

// --- get_analytics ----------------------------------------------------------
server.registerTool(
  "get_analytics",
  {
    title: "Get analytics",
    description:
      "Pull the FULL analytics dashboard payload for a time window and (optionally) a single " +
      "landing page. Returns everything the admin Analytics tab shows: totals (visitors, orders, " +
      "revenue, AOV, conversion rate, abandoned, avg time/scroll), the step conversion funnel " +
      "(Landed→Pack→Contact→Address→Payment→Ordered) with CTR, the clickable segments box " +
      "(COD / prepaid / half-filled with the exact users), daily series, traffic sources, " +
      "device/OS/brand splits, locations + India city-tiers, network types, section attention, " +
      "live + recent visitors, per-visitor drop-offs, and the auto-generated insights. " +
      "Order metrics derive from the authoritative leads table (COD + prepaid + real amounts).",
    inputSchema: {
      days: z.number().int().min(1).max(90).optional()
        .describe("Window length in days (1-90). Default 7."),
      page: z.string().optional()
        .describe(
          "Scope to one landing page by path, e.g. \"/ashwagold-10g\", \"/\", \"/light\", or a " +
          "DB page \"/p/<slug>\". Omit or pass \"all\" for the whole site. Use list_pages to see options."
        ),
    },
  },
  async ({ days, page }) => {
    const qs = new URLSearchParams();
    if (days) qs.set("days", String(days));
    if (page) qs.set("page", page);
    const r = await apiGet(`/api/admin/analytics${qs.toString() ? "?" + qs.toString() : ""}`);
    if (!r.ok) return errorResult(r.error);
    return textResult(pretty(r.data));
  }
);

// --- list_orders ------------------------------------------------------------
server.registerTool(
  "list_orders",
  {
    title: "List orders & leads",
    description:
      "Fetch the raw orders/leads table behind the admin Orders tab: summary stats (total, " +
      "completed, partial/abandoned, nudged, revenue) and every row (name, phone, pack, amount, " +
      "payment method, status, the three addresses incl. GPS, Shopify sync state, timestamps, and " +
      "any cached delivery-location verification). Optionally filter by status.",
    inputSchema: {
      status: z.enum(["all", "completed", "partial"]).optional()
        .describe("Filter rows: \"completed\" (orders), \"partial\" (abandoned/half-filled), or \"all\" (default)."),
      limit: z.number().int().min(1).max(1000).optional()
        .describe("Max rows to return (default: all returned by the server, up to 1000)."),
    },
  },
  async ({ status, limit }) => {
    const r = await apiGet("/api/admin/data");
    if (!r.ok) return errorResult(r.error);
    const data = r.data || {};
    let rows = Array.isArray(data.rows) ? data.rows : [];
    if (status && status !== "all") {
      rows = status === "completed"
        ? rows.filter((x) => x.status === "completed")
        : rows.filter((x) => x.status !== "completed");
    }
    if (limit) rows = rows.slice(0, limit);
    return textResult(pretty({ stats: data.stats, count: rows.length, rows }));
  }
);

// --- get_visitor_journey ----------------------------------------------------
server.registerTool(
  "get_visitor_journey",
  {
    title: "Get a visitor's journey",
    description:
      "Fetch one visitor's complete journey by session id (sid) — the same data the admin " +
      "journey modal shows: page(s), source/UTM/referrer, device/OS/browser, network type/ISP, " +
      "location + tier, furthest funnel step, per-section dwell times, scroll depth, WhatsApp " +
      "clicks, timestamps, and any matched order/lead (by phone). Get sids from get_analytics " +
      "(the `recent` / `dropoffs` / segment `users` arrays carry a `sid`).",
    inputSchema: {
      sid: z.string().describe("The visitor session id (e.g. \"ag-mqyhwabcii0vbw\")."),
    },
  },
  async ({ sid }) => {
    const r = await apiGet(`/api/admin/visit?sid=${encodeURIComponent(sid)}`);
    if (!r.ok) {
      if (r.status === 404) return errorResult(`No visit found for sid "${sid}".`);
      return errorResult(r.error);
    }
    return textResult(pretty(r.data));
  }
);

// --- list_pages -------------------------------------------------------------
server.registerTool(
  "list_pages",
  {
    title: "List landing pages",
    description:
      "List the landing pages known to the site (slug, title, status, URL). Useful for picking a " +
      "valid `page` value for get_analytics. Site pages are /, /light, /ashwagold-10g; DB pages " +
      "are served at /p/<slug>.",
    inputSchema: {},
  },
  async () => {
    const r = await apiGet("/api/admin/pages");
    if (!r.ok) return errorResult(r.error);
    return textResult(pretty(r.data?.pages ?? r.data));
  }
);

// --- get_settings -----------------------------------------------------------
server.registerTool(
  "get_settings",
  {
    title: "Get settings & integration status",
    description:
      "Fetch the admin Settings payload: WhatsApp provider/sender/templates/abandon-timer, contact " +
      "numbers, and the configured/missing status of Shopify, Razorpay, Meta Pixel/CAPI and Meta " +
      "Ads, plus the live Cloud Run revision and landing pages. Secrets are reported as set/missing " +
      "only — never their values.",
    inputSchema: {},
  },
  async () => {
    const r = await apiGet("/api/admin/settings");
    if (!r.ok) return errorResult(r.error);
    return textResult(pretty(r.data));
  }
);

// --- analytics_help ---------------------------------------------------------
server.registerTool(
  "analytics_help",
  {
    title: "Analytics data guide",
    description: "Explain what each tool returns and how to read the Nutriherbs analytics data.",
    inputSchema: {},
  },
  async () =>
    textResult(
      [
        "Nutriherbs analytics — how to read it",
        "=====================================",
        "",
        "Tools:",
        "  get_analytics(days?, page?)  — the whole dashboard payload for a window/page.",
        "  list_orders(status?, limit?) — the raw orders/leads table + summary stats.",
        "  get_visitor_journey(sid)     — one visitor's full journey (sids come from get_analytics).",
        "  list_pages()                 — valid `page` values for get_analytics.",
        "  get_settings()               — integrations + live revision (no secret values).",
        "",
        "Reading get_analytics:",
        "  - totals: visitors, orders, revenue (₹), aov, conversionRate (%), abandoned, avgTimeSec, avgScroll.",
        "  - funnel: [Landed, Pack, Contact, Address, Payment, Ordered] each with count, pct (of landed), ctr (vs prev step).",
        "  - segments: { cod, prepaid, halffilled } each { count, users[] }; users carry name/phone/place/amount/pack/sid.",
        "  - sources / devices / locations / tiers / ipTypes: visit counts (+ order counts where shown).",
        "  - recent / dropoffs: per-visitor rows (each has a `sid` for get_visitor_journey).",
        "  - ALL order metrics come from the authoritative leads table (COD + prepaid, real amounts),",
        "    attributed to a page via the visit that placed the order.",
        "",
        "Tips:",
        "  - Default window is 7 days; pass days=30/90 for longer trends.",
        "  - Omit page (or page=\"all\") for the whole site; scope with page=\"/ashwagold-10g\" etc.",
        "  - This connection is read-only.",
      ].join("\n")
    )
);

// ---------------------------------------------------------------------------
// Start the server over stdio
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[nutriherbs-analytics-mcp] ready (base=${BASE}). Listening on stdio.\n`);
}

main().catch((err) => {
  process.stderr.write(`[nutriherbs-analytics-mcp] FATAL: failed to start: ${err?.message || String(err)}\n`);
  process.exit(1);
});
