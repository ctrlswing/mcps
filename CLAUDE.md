# ctrlswing MCP Servers

Standalone MCP servers published independently. npm workspaces monorepo.

## Structure

```
bing-ads/        # Microsoft Advertising (Bing Ads) API (npm: @ctrlswing/bing-ads-mcp)
google-ads/      # Google Ads API via GAQL (npm: @ctrlswing/google-ads-mcp)
linkedin-ads/    # LinkedIn Marketing API (npm: @ctrlswing/linkedin-ads-mcp)
meta-ads/        # Meta Ads (Facebook/Instagram) API (npm: @ctrlswing/meta-ads-mcp)
pinterest-ads/   # Pinterest Ads API v5 (npm: @ctrlswing/pinterest-ads-mcp)
tiktok-ads/      # TikTok for Business API (npm: @ctrlswing/tiktok-ads-mcp)
```

## Commands

```bash
npm install          # from repo root
npm run build        # build all JS/TS servers
npm run test         # test all JS/TS servers
```

## Conventions

- Brand name is lowercase `ctrlswing` everywhere.
- Each server can also run tests independently: `cd <server> && npm test`.

## Gotchas

- **npm workspaces** — run `npm install` from root, not from individual server dirs.
