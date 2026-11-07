# nutriherbs-landing-mcp

An [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server that lets
Claude (Desktop / Code) and other MCP clients **create and manage landing pages on
the Nutriherbs site** through the admin REST API.

It runs over **stdio** using the official `@modelcontextprotocol/sdk` and talks to
the Nutriherbs server's admin endpoints, authenticating with the `X-Admin-Key`
header.

## Tools exposed

| Tool | Args | What it does |
| --- | --- | --- |
| `list_landing_pages` | – | List all pages (slug, title, status, updated_at, url). |
| `get_landing_page` | `slug` | Fetch one page including its full HTML. |
| `create_or_update_landing_page` | `slug`, `title`, `html`, `status?` | Create or update a page (matched by slug). Returns the public URL. |
| `publish_landing_page` | `slug` | Make a page publicly viewable. |
| `unpublish_landing_page` | `slug` | Hide a page (without deleting it). |
| `delete_landing_page` | `slug` | Permanently delete a page. |
| `landing_page_help` | – | Authoring guidance (full HTML docs, auto-injected analytics, embedding the order form). |

Published pages are public at `{NUTRI_BASE}/p/<slug>`.

## Requirements

- **Node.js >= 18** (uses the global `fetch`).

## Install

```bash
cd tools/landing-mcp
npm install
```

## Configuration (environment variables)

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `NUTRI_ADMIN_KEY` | **yes** | – | Value sent in the `X-Admin-Key` header — this is the **site admin password**. Keep it secret. |
| `NUTRI_BASE` | no | `https://first.try.nutriherbs.in` | Base URL of the Nutriherbs server. |

> **Security:** `NUTRI_ADMIN_KEY` is the admin password for the live site. Never
> commit it, never paste it into shared logs. Store it only in your local MCP client
> config (which lives on your machine).

## Quick manual check

```bash
NUTRI_ADMIN_KEY=your-admin-password node index.js
# Prints "[nutriherbs-landing-mcp] ready ..." to stderr and waits on stdio.
# (Ctrl-C to stop. Real use is via an MCP client, not interactively.)
```

## Add to Claude Code

Replace the path with the absolute path on your machine and use your real admin key:

```bash
claude mcp add nutriherbs-landing \
  --env NUTRI_BASE=https://first.try.nutriherbs.in \
  --env NUTRI_ADMIN_KEY=your-admin-password \
  -- node /Users/bitan/Desktop/Nutri/tools/landing-mcp/index.js
```

## Add to Claude Desktop

Edit your `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`)
and add an entry under `mcpServers`:

```json
{
  "mcpServers": {
    "nutriherbs-landing": {
      "command": "node",
      "args": ["/Users/bitan/Desktop/Nutri/tools/landing-mcp/index.js"],
      "env": {
        "NUTRI_BASE": "https://first.try.nutriherbs.in",
        "NUTRI_ADMIN_KEY": "your-admin-password"
      }
    }
  }
}
```

Restart Claude Desktop after editing the config. The tools above then appear in the
client and can be called by name.

## Authoring landing pages

- A page is a **full standalone HTML document** (`<!doctype html> … </html>`), served
  as-is at `{NUTRI_BASE}/p/<slug>`.
- **Analytics are automatic** — the server auto-injects a tracker, so you do not add
  any tracking script yourself.
- **Order form** — embed the Nutriherbs order flow via an iframe to `{NUTRI_BASE}/order`:

  ```html
  <iframe src="https://first.try.nutriherbs.in/order"
          style="width:100%;max-width:480px;height:720px;border:0;"
          loading="lazy" title="Order form"></iframe>
  ```

- **Slugs** must be URL-safe: lowercase letters, numbers and hyphens only
  (e.g. `summer-sale-2026`).

Call the `landing_page_help` tool any time for this same guidance.
