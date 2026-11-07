#!/usr/bin/env node
/**
 * Nutriherbs Landing-Page MCP server.
 *
 * Exposes the Nutriherbs admin landing-page REST API as MCP tools over stdio,
 * so Claude (Desktop / Code) and other MCP clients can create and manage
 * landing pages on the Nutriherbs site.
 *
 * Configuration (environment variables):
 *   NUTRI_BASE       Base URL of the Nutriherbs server.
 *                    Default: https://first.try.nutriherbs.in
 *   NUTRI_ADMIN_KEY  Required. Value sent in the `X-Admin-Key` header
 *                    (the site admin password). Keep this secret.
 *
 * REST contract (fixed — this server is built against exactly this):
 *   GET    {BASE}/api/admin/pages
 *   GET    {BASE}/api/admin/pages/:slug
 *   POST   {BASE}/api/admin/pages              body { slug, title, html, status? }
 *   POST   {BASE}/api/admin/pages/:slug/publish
 *   POST   {BASE}/api/admin/pages/:slug/unpublish
 *   DELETE {BASE}/api/admin/pages/:slug
 * All requests send header `X-Admin-Key: <key>`.
 * A published page is publicly viewable at {BASE}/p/<slug>.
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
  // We log to stderr (never stdout, which carries the MCP protocol) and exit,
  // because every tool needs the admin key to do anything useful.
  process.stderr.write(
    "[nutriherbs-landing-mcp] FATAL: NUTRI_ADMIN_KEY is not set. " +
      "Set it to the site admin password (the X-Admin-Key value) and restart.\n"
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

/**
 * Perform an authenticated request against the admin API.
 *
 * Never throws: on any failure it returns an object whose `ok` is false and
 * whose `error` is a human-readable description, so tool handlers can surface
 * the problem as text instead of crashing the server.
 *
 * @param {string} method  HTTP method.
 * @param {string} path    Path beginning with "/", appended to BASE.
 * @param {object} [body]  Optional JSON body.
 * @returns {Promise<{ok: boolean, status?: number, data?: any, error?: string}>}
 */
async function apiRequest(method, path, body) {
  const url = `${BASE}${path}`;
  const headers = { "X-Admin-Key": ADMIN_KEY };
  const init = { method, headers };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    // Network-level failure (DNS, connection refused, TLS, etc.).
    return { ok: false, error: `Network error calling ${method} ${url}: ${err?.message || String(err)}` };
  }

  // Read the body as text first so we can report it even when it is not JSON.
  const raw = await res.text().catch(() => "");
  let data;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw; // Non-JSON response (e.g. an HTML error page).
    }
  }

  if (!res.ok) {
    const detail =
      typeof data === "string"
        ? data
        : data
          ? JSON.stringify(data)
          : res.statusText;
    return {
      ok: false,
      status: res.status,
      data,
      error: `${method} ${url} failed with HTTP ${res.status}: ${detail || "(no body)"}`,
    };
  }

  return { ok: true, status: res.status, data };
}

// Wrap a result payload as an MCP text content block.
function textResult(text) {
  return { content: [{ type: "text", text }] };
}

// Wrap a result payload as an MCP error text content block.
function errorResult(text) {
  return { content: [{ type: "text", text }], isError: true };
}

// Pretty-print any value for display in a text block.
function pretty(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

// Validate a slug: lowercase letters, numbers and hyphens only.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function validateSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return (
      `Invalid slug "${slug}". Slugs must be URL-safe: lowercase letters, ` +
      `numbers and hyphens only (e.g. "summer-sale-2026"), no leading/trailing ` +
      `or repeated hyphens, no spaces or uppercase.`
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// MCP server + tools
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "nutriherbs-landing-mcp",
  version: "1.0.0",
});

// --- list_landing_pages -----------------------------------------------------
server.registerTool(
  "list_landing_pages",
  {
    title: "List landing pages",
    description:
      "List all Nutriherbs landing pages with their slug, title, status, last-updated time and URL.",
    inputSchema: {},
  },
  async () => {
    try {
      const r = await apiRequest("GET", "/api/admin/pages");
      if (!r.ok) return errorResult(r.error);
      const pages = r.data?.pages ?? r.data;
      return textResult(
        `Landing pages on ${BASE}:\n\n${pretty(pages)}`
      );
    } catch (err) {
      return errorResult(`Unexpected error in list_landing_pages: ${err?.message || String(err)}`);
    }
  }
);

// --- get_landing_page -------------------------------------------------------
server.registerTool(
  "get_landing_page",
  {
    title: "Get a landing page",
    description:
      "Fetch a single landing page by slug, including its full HTML, status and timestamps.",
    inputSchema: {
      slug: z.string().describe("The page slug, e.g. \"summer-sale-2026\"."),
    },
  },
  async ({ slug }) => {
    try {
      const bad = validateSlug(slug);
      if (bad) return errorResult(bad);
      const r = await apiRequest("GET", `/api/admin/pages/${encodeURIComponent(slug)}`);
      if (!r.ok) {
        if (r.status === 404) return errorResult(`No landing page found with slug "${slug}".`);
        return errorResult(r.error);
      }
      return textResult(pretty(r.data));
    } catch (err) {
      return errorResult(`Unexpected error in get_landing_page: ${err?.message || String(err)}`);
    }
  }
);

// --- create_or_update_landing_page -----------------------------------------
server.registerTool(
  "create_or_update_landing_page",
  {
    title: "Create or update a landing page",
    description:
      "Create a new landing page or update an existing one (matched by slug). " +
      "The page is a full standalone HTML document. Pass status \"published\" to " +
      "make it publicly viewable immediately, or \"draft\" (default on the server) " +
      "to keep it hidden. Returns the public URL.",
    inputSchema: {
      slug: z
        .string()
        .describe("URL-safe slug: lowercase letters, numbers and hyphens only, e.g. \"summer-sale-2026\"."),
      title: z.string().describe("Human-readable page title."),
      html: z
        .string()
        .describe(
          "Full standalone HTML document for the page (<!doctype html> … </html>). " +
            "The server auto-injects an analytics tracker; the order form can be embedded " +
            "via an iframe to /order. See the landing_page_help tool for details."
        ),
      status: z
        .enum(["draft", "published"])
        .optional()
        .describe("Optional. \"draft\" or \"published\". If omitted, the server default applies."),
    },
  },
  async ({ slug, title, html, status }) => {
    try {
      const bad = validateSlug(slug);
      if (bad) return errorResult(bad);

      const body = { slug, title, html };
      if (status !== undefined) body.status = status;

      const r = await apiRequest("POST", "/api/admin/pages", body);
      if (!r.ok) return errorResult(r.error);

      const url = r.data?.url || `${BASE}/p/${slug}`;
      const publicNote =
        status === "published"
          ? `It is published and publicly viewable at: ${url}`
          : `Public URL (visible once published): ${url}`;
      return textResult(
        `Saved landing page "${slug}".\n${publicNote}\n\nServer response:\n${pretty(r.data)}`
      );
    } catch (err) {
      return errorResult(
        `Unexpected error in create_or_update_landing_page: ${err?.message || String(err)}`
      );
    }
  }
);

// --- publish_landing_page ---------------------------------------------------
server.registerTool(
  "publish_landing_page",
  {
    title: "Publish a landing page",
    description: "Publish a landing page so it becomes publicly viewable at {BASE}/p/<slug>.",
    inputSchema: {
      slug: z.string().describe("The slug of the page to publish."),
    },
  },
  async ({ slug }) => {
    try {
      const bad = validateSlug(slug);
      if (bad) return errorResult(bad);
      const r = await apiRequest("POST", `/api/admin/pages/${encodeURIComponent(slug)}/publish`);
      if (!r.ok) {
        if (r.status === 404) return errorResult(`No landing page found with slug "${slug}".`);
        return errorResult(r.error);
      }
      return textResult(
        `Published "${slug}". It is now publicly viewable at: ${BASE}/p/${slug}`
      );
    } catch (err) {
      return errorResult(`Unexpected error in publish_landing_page: ${err?.message || String(err)}`);
    }
  }
);

// --- unpublish_landing_page -------------------------------------------------
server.registerTool(
  "unpublish_landing_page",
  {
    title: "Unpublish a landing page",
    description: "Unpublish a landing page so it is no longer publicly viewable (it is not deleted).",
    inputSchema: {
      slug: z.string().describe("The slug of the page to unpublish."),
    },
  },
  async ({ slug }) => {
    try {
      const bad = validateSlug(slug);
      if (bad) return errorResult(bad);
      const r = await apiRequest("POST", `/api/admin/pages/${encodeURIComponent(slug)}/unpublish`);
      if (!r.ok) {
        if (r.status === 404) return errorResult(`No landing page found with slug "${slug}".`);
        return errorResult(r.error);
      }
      return textResult(`Unpublished "${slug}". It is no longer publicly viewable.`);
    } catch (err) {
      return errorResult(`Unexpected error in unpublish_landing_page: ${err?.message || String(err)}`);
    }
  }
);

// --- delete_landing_page ----------------------------------------------------
server.registerTool(
  "delete_landing_page",
  {
    title: "Delete a landing page",
    description: "Permanently delete a landing page by slug. This cannot be undone.",
    inputSchema: {
      slug: z.string().describe("The slug of the page to delete."),
    },
  },
  async ({ slug }) => {
    try {
      const bad = validateSlug(slug);
      if (bad) return errorResult(bad);
      const r = await apiRequest("DELETE", `/api/admin/pages/${encodeURIComponent(slug)}`);
      if (!r.ok) {
        if (r.status === 404) return errorResult(`No landing page found with slug "${slug}".`);
        return errorResult(r.error);
      }
      return textResult(`Deleted landing page "${slug}".`);
    } catch (err) {
      return errorResult(`Unexpected error in delete_landing_page: ${err?.message || String(err)}`);
    }
  }
);

// --- landing_page_help ------------------------------------------------------
server.registerTool(
  "landing_page_help",
  {
    title: "Landing page authoring help",
    description:
      "Guidance on how to author Nutriherbs landing pages (HTML structure, analytics, order form).",
    inputSchema: {},
  },
  async () => {
    return textResult(
      [
        "How to author a Nutriherbs landing page",
        "=======================================",
        "",
        "1. A page is a FULL standalone HTML document.",
        "   Provide a complete document starting with <!doctype html> and including",
        "   <html>, <head> (with <meta charset> and a responsive viewport) and <body>.",
        "   Put all CSS in a <style> tag and any JS in <script> tags inline — the page",
        "   is served as-is at " + BASE + "/p/<slug>.",
        "",
        "2. Analytics are automatic.",
        "   The server auto-injects an analytics tracker into every served page, so you",
        "   do NOT need to add any tracking script yourself. Just write the content.",
        "",
        "3. Embedding the order form.",
        "   The Nutriherbs order form lives at " + BASE + "/order and can be embedded",
        "   directly via an iframe, for example:",
        "",
        '     <iframe src="' + BASE + '/order"',
        '             style="width:100%;max-width:480px;height:720px;border:0;"',
        '             loading="lazy" title="Order form"></iframe>',
        "",
        "   Place it wherever you want the purchase flow to appear.",
        "",
        "4. Workflow.",
        "   - create_or_update_landing_page  to save (status \"draft\" or \"published\").",
        "   - publish_landing_page / unpublish_landing_page to toggle visibility.",
        "   - Published pages are public at " + BASE + "/p/<slug>.",
        "",
        "5. Slugs must be URL-safe: lowercase letters, numbers and hyphens only",
        "   (e.g. \"summer-sale-2026\").",
      ].join("\n")
    );
  }
);

// ---------------------------------------------------------------------------
// Start the server over stdio
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Note: do not write to stdout — it is the MCP protocol channel.
  process.stderr.write(
    `[nutriherbs-landing-mcp] ready (base=${BASE}). Listening on stdio.\n`
  );
}

main().catch((err) => {
  process.stderr.write(
    `[nutriherbs-landing-mcp] FATAL: failed to start: ${err?.message || String(err)}\n`
  );
  process.exit(1);
});
