# Nutriherbs Analytics MCP

A read-only [MCP](https://modelcontextprotocol.io) server that exposes the Nutriherbs
admin **analytics + orders** data as tools, so Claude can pull everything the Analytics
dashboard shows — totals, conversion funnel, segments (COD / prepaid / half-filled),
visitor flow, drop-offs, sources, locations/tiers, devices, per-visitor journeys — plus
the raw orders/leads table and the integration/settings status.

It only performs `GET` requests. It **cannot** place orders, edit pages, or change settings.

## Tools

| Tool | What it returns |
|------|-----------------|
| `get_analytics(days?, page?)` | Full dashboard payload for a window (1–90d) and optional landing page. Totals, funnel+CTR, segments with users, daily series, sources, devices/OS/brand, locations + India tiers, network types, section attention, live/recent visitors, drop-offs, insights. |
| `list_orders(status?, limit?)` | Raw orders/leads table + summary stats. Filter `completed` / `partial` / `all`. |
| `get_visitor_journey(sid)` | One visitor's complete journey by session id (sids come from `get_analytics`). |
| `list_pages()` | Landing pages (valid `page` values for `get_analytics`). |
| `get_settings()` | Integrations status (Shopify/Razorpay/Pixel/CAPI/Ads), WhatsApp config, live revision. Secrets shown set/missing only. |
| `analytics_help()` | How to read the data. |

## Configuration

| Env var | Required | Default | Meaning |
|---------|----------|---------|---------|
| `NUTRI_BASE` | no | `https://first.try.nutriherbs.in` | Base URL of the Nutriherbs server. |
| `NUTRI_ADMIN_KEY` | **yes** | — | Sent as the `X-Admin-Key` header = the site admin password. Keep secret. |

## Connect — hosted endpoint (recommended, works for the whole team)

The server also exposes this same MCP over HTTP at **`/mcp`**, so anyone can connect with
just the URL + the admin key — no clone, no install, no file paths:

```bash
claude mcp add --transport http nutriherbs-analytics \
  https://first.try.nutriherbs.in/mcp \
  --header "X-Admin-Key: <admin pass>"
```

Claude Desktop (via `mcp-remote`):

```json
{
  "mcpServers": {
    "nutriherbs-analytics": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://first.try.nutriherbs.in/mcp", "--header", "X-Admin-Key: <admin pass>"]
    }
  }
}
```

The hosted endpoint is gated by `X-Admin-Key` (= admin password), stateless, read-only,
and exposes the exact same tools as the local stdio server below.

---

## Local stdio server (alternative, requires this repo on the machine)

## Install

```bash
cd tools/analytics-mcp
npm install
```

## Connect (Claude Code)

```bash
claude mcp add nutriherbs-analytics \
  -e NUTRI_BASE=https://first.try.nutriherbs.in \
  -e NUTRI_ADMIN_KEY=<admin pass> \
  -- node /Users/bitan/Desktop/Nutri/tools/analytics-mcp/index.js
```

## Connect (Claude Desktop)

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nutriherbs-analytics": {
      "command": "node",
      "args": ["/Users/bitan/Desktop/Nutri/tools/analytics-mcp/index.js"],
      "env": {
        "NUTRI_BASE": "https://first.try.nutriherbs.in",
        "NUTRI_ADMIN_KEY": "<admin pass>"
      }
    }
  }
}
```

Then ask things like:
- "What's the AshwaGold conversion rate and biggest funnel leak over the last 30 days?"
- "List the half-filled forms from last week with phone numbers."
- "Pull the full journey for the visitor who dropped at Payment."

## Auth note

`X-Admin-Key` is accepted by the whole admin API (the server's `requireAuth` honours it
alongside browser basic-auth). The key is the admin password — treat it like one.
