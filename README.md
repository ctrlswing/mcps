# ctrlswing MCP Servers

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Open-source MCP servers built from real paid media workflows.

Built by Jackson Dean at [ctrlswing](https://ctrlswing.com) — agent-native workflows and tools for e-commerce search and shopping.

## Servers

| Server | Description | Language | Install |
|--------|-------------|----------|---------|
| [google-ads](./google-ads/) | Google Ads API via GAQL | Node.js | `npm i @ctrlswing/google-ads-mcp` |
| [bing-ads](./bing-ads/) | Microsoft Advertising campaigns, reporting, and mutations | Node.js | `npm i -g @ctrlswing/bing-ads-mcp` |
| [meta-ads](./meta-ads/) | Meta (Facebook/Instagram) Ads API | Node.js | `npm i @ctrlswing/meta-ads-mcp` |
| [linkedin-ads](./linkedin-ads/) | LinkedIn Marketing API campaigns, analytics, and mutations | Node.js | `npm i @ctrlswing/linkedin-ads-mcp` |
| [tiktok-ads](./tiktok-ads/) | TikTok for Business API campaigns, reporting, and mutations | Node.js | `npm i @ctrlswing/tiktok-ads-mcp` |
| [pinterest-ads](./pinterest-ads/) | Pinterest Ads API v5 campaigns, analytics, and mutations | Node.js | `npm i @ctrlswing/pinterest-ads-mcp` |

Each server has its own README with setup instructions and API details.

## Maintenance Scope

**Google Ads** and **Bing Ads** are the actively developed priorities. Meta, LinkedIn, TikTok, and Pinterest connectors remain available in maintenance mode.

## Development

```bash
npm install
npm run build
npm test
```

## Links

- [ctrlswing.com](https://ctrlswing.com) — tools, notes, and e-commerce AI workflows
- [X](https://x.com/ctrlswing) / [LinkedIn](https://www.linkedin.com/in/jackson-d-9979a7a0/) / [GitHub](https://github.com/ctrlswing)

## License

MIT
