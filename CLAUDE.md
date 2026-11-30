# ctrlswing MCP Servers

Standalone MCP servers published independently. npm workspaces monorepo.

## Structure

```
google-ads/      # Active: Google Ads API via GAQL + dry-run mutations (npm: @ctrlswing/google-ads-mcp)
bing-ads/        # Active: Microsoft Advertising API + Merchant Center feeds (npm: @ctrlswing/bing-ads-mcp)
linkedin-ads/    # Parked (no active development)
meta-ads/        # Archived (superseded by Meta's official hosted MCP)
pinterest-ads/   # Parked (no active development)
tiktok-ads/      # Archived (superseded by TikTok's official hosted MCP)
```

## Commands

```bash
npm install              # from repo root
npm test -w google-ads   # test Google Ads MCP
npm test -w bing-ads     # test Bing Ads MCP
```

## Conventions

- Brand name is lowercase `ctrlswing` everywhere.
- Active development and Official MCP Registry publishing (`server.json`) apply only to `google-ads` and `bing-ads`.
- Each server can also run tests independently: `cd <server> && npm test`.

## Gotchas

- **npm workspaces** — run `npm install` from root, not from individual server dirs.
