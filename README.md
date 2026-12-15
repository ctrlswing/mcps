# ctrlswing MCP Servers

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Open-source MCP servers for **Google Ads** and **Microsoft Advertising (Bing Ads)** by Jackson Dean at [ctrlswing](https://ctrlswing.com).

## Active Servers

Use Node.js 22.12 or later to run both servers. Google validates changes before issuing a single-use token. Microsoft previews requests locally by default.

| Server | Description | Install |
|--------|-------------|---------|
| [google-ads](./google-ads/) | GAQL, field discovery, multi-MCC routing, and two-step writes | `npx -y @ctrlswing/google-ads-mcp@latest` |
| [bing-ads](./bing-ads/) | Microsoft Advertising campaigns, Shopping mutations, reporting, and Merchant Center feeds | `npx -y @ctrlswing/bing-ads-mcp@latest` |

Set `GOOGLE_ADS_READ_ONLY=true` or `BING_ADS_READ_ONLY=true` to disable that server's write tool. Each platform still enforces its own permissions.

## Archived / Parked Connectors

These connectors remain in the repository for reference only and are **not** actively maintained or published to the Official MCP Registry:

| Server | Status | Why |
|--------|--------|-----|
| [meta-ads](./meta-ads/) | Archived | Meta now ships an official hosted MCP (`mcp.facebook.com/ads`) with browser OAuth and full paused-by-default writes. |
| [tiktok-ads](./tiktok-ads/) | Archived | TikTok for Business now ships an official hosted MCP with browser OAuth and full writes. |
| [linkedin-ads](./linkedin-ads/) | Parked | Outside core e-commerce Search & Shopping focus. |
| [pinterest-ads](./pinterest-ads/) | Parked | Outside active daily focus (may revisit if needed while Pinterest's official MCP stays in closed alpha). |

## Development

```bash
npm install
npm test -w google-ads
npm test -w bing-ads
```

## Links

- [ctrlswing.com](https://ctrlswing.com) — tools, notes, and e-commerce AI workflows
- [X](https://x.com/ctrlswing) / [LinkedIn](https://www.linkedin.com/in/jackson-d-9979a7a0/) / [GitHub](https://github.com/ctrlswing)

## License

MIT
