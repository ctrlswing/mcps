# @ctrlswing/google-ads-mcp

[![npm version](https://badge.fury.io/js/@ctrlswing%2Fgoogle-ads-mcp.svg)](https://www.npmjs.com/package/@ctrlswing/google-ads-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

MCP server for Google Ads API access via GAQL (Google Ads Query Language). Built by a practitioner managing 25+ ad accounts daily — not a demo.

Built by Jackson Dean at [ctrlswing](https://ctrlswing.com) — agent-native workflows and tools for e-commerce search and shopping.

## What It Does

- **List accounts** accessible under your MCC or individual credentials
- **Query anything** with raw GAQL — campaigns, ad groups, keywords, search terms, assets, any resource
- **Mutate entities** — campaigns, ad groups, ads, keywords, budgets, assets with dry-run safety
- **Resources and prompts** — bundled GAQL reference docs and operation templates

## Installation

### Codex Plugin

The [Google Ads Codex plugin](https://github.com/ctrlswing/mcps/tree/main/google-ads/codex/google-ads) packages this MCP server with account-routing and reporting instructions. It uses the published npm runtime or an existing named connector and keeps credentials outside the package. See the [plugin setup guide](https://github.com/ctrlswing/mcps/blob/main/google-ads/codex/google-ads/README.md) for installation and sharing.

Build a shareable ZIP from this directory with `python3 scripts/package-codex-plugin.py`.

### Standalone Use

```bash
npx @ctrlswing/google-ads-mcp@latest
```

Or install globally:

```bash
npm install -g @ctrlswing/google-ads-mcp
google-ads-mcp
```

## Configuration

### Required

| Variable | Description |
|----------|-------------|
| `GOOGLE_ADS_CLIENT_ID` | OAuth 2.0 Client ID from your Google Cloud project |
| `GOOGLE_ADS_CLIENT_SECRET` | OAuth 2.0 Client Secret from your Google Cloud project |
| `GOOGLE_ADS_REFRESH_TOKEN` | OAuth 2.0 Refresh Token |

> Google sunset Google Ads API developer tokens on September 9, 2026 — API access is now managed directly in your Google Cloud project. `GOOGLE_ADS_DEVELOPER_TOKEN` is optional and accepted only for legacy configs.

### Optional

| Variable | Description |
|----------|-------------|
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Preferred MCC Account ID (10 digits; dashes/spaces accepted). Checked first when auto-routing, rather than forced for accounts under other MCCs |
| `GOOGLE_ADS_DEFAULT_CUSTOMER_ID` | Default account ID for queries |
| `GOOGLE_ADS_READ_ONLY` | Set to `true` to hide the mutate tool entirely — query and list only |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Legacy only (optional post-Sept 2026) |

### MCP Config Example

```json
{
  "mcpServers": {
    "google-ads": {
      "command": "npx",
      "args": ["-y", "@ctrlswing/google-ads-mcp@latest"],
      "env": {
        "GOOGLE_ADS_CLIENT_ID": "your-client-id",
        "GOOGLE_ADS_CLIENT_SECRET": "your-client-secret",
        "GOOGLE_ADS_REFRESH_TOKEN": "your-refresh-token",
        "GOOGLE_ADS_LOGIN_CUSTOMER_ID": "1234567890",
        "GOOGLE_ADS_READ_ONLY": "true"
      }
    }
  }
}
```

Remove `GOOGLE_ADS_READ_ONLY` or set to `false` to enable the mutate tool.

## Tools

### list_accounts

Discover all accessible Google Ads accounts via `listAccessibleCustomers` and walk reachable MCC hierarchies. Closed and canceled accounts are omitted unless requested.

**Parameters:**
- `login_customer_id` (string, optional): MCC account ID to enumerate specifically instead of discovering all accessible hierarchies
- `include_manager_accounts` (boolean, optional): Include manager (MCC) accounts in results (default: false)
- `include_closed_accounts` (boolean, optional): Include `CLOSED` and `CANCELED` accounts in results (default: false)

**Returns:** Array of account objects with ID, name, `is_manager`, currency, timezone, status, and resolved `login_customer_id` (plus routing metadata in every response).

### Automatic `login_customer_id` routing

For `query` and write tools, `login_customer_id` is resolved automatically in this order and reported (along with how it was chosen) in every response:
1. Explicit `login_customer_id` parameter (forced).
2. `GOOGLE_ADS_LOGIN_CUSTOMER_ID` env var (preferred — checked first in a single query; unlike earlier versions, it is no longer forced for accounts outside its hierarchy).
3. The single top-level accessible MCC hierarchy containing the target customer (nested sub-MCCs inside one hierarchy are not ambiguous; if two separate top-level MCCs reach the account, the server refuses and lists the candidates).
4. Direct access to the customer.

### query

Execute any GAQL SELECT query. Returns clean JSON results.

**Parameters:**
- `customer_id` (string, optional): Account ID (10 digits, no dashes)
- `login_customer_id` (string, optional): MCC account ID to authenticate through (overrides `GOOGLE_ADS_LOGIN_CUSTOMER_ID`)
- `query` (string, required): GAQL SELECT query
- `limit` (integer, optional): Max rows to return (default: 100, max: 10000)

**Example:**
```javascript
{
  "customer_id": "1234567890",
  "query": "SELECT campaign.name, campaign.status FROM campaign WHERE campaign.status = 'ENABLED'",
  "limit": 50
}
```

### mutate

Execute write operations using GoogleAdsService.Mutate.

**Parameters:**
- `customer_id` (string, optional): Account ID
- `login_customer_id` (string, optional): MCC account ID to authenticate through (overrides `GOOGLE_ADS_LOGIN_CUSTOMER_ID`)
- `operations` (array, required): Mutation operations
- `partial_failure` (boolean, optional): Enable partial failure mode (default: true)
- `dry_run` (boolean, optional): Validate without executing (default: true for safety)

**Example:**
```javascript
{
  "customer_id": "1234567890",
  "operations": [
    {
      "update": {
        "resource_name": "customers/1234567890/campaigns/123",
        "status": "PAUSED"
      }
    }
  ],
  "dry_run": false
}
```

#### Working with Responsive Search Ads (RSAs)

RSAs have two different resource types with different mutability:

| Resource | Entity | Use Case |
|----------|--------|----------|
| `customers/{id}/ads/{ad_id}` | `ad` | Update ad **content** (headlines, descriptions, URLs) |
| `customers/{id}/adGroupAds/{ad_group_id}~{ad_id}` | `ad_group_ad` | Change ad **status** (pause, enable, remove) |

**Update RSA headlines/descriptions** (use `entity: 'ad'`):
```javascript
{
  "operations": [{
    "entity": "ad",
    "operation": "update",
    "resource": {
      "resource_name": "customers/1234567890/ads/9876543210",
      "responsive_search_ad": {
        "headlines": [
          {"text": "New Headline 1"},
          {"text": "New Headline 2"},
          {"text": "New Headline 3"}
        ],
        "descriptions": [
          {"text": "New Description 1"},
          {"text": "New Description 2"}
        ]
      },
      "final_urls": ["https://example.com"]
    }
  }],
  "dry_run": false
}
```

**Change RSA status** (use `entity: 'ad_group_ad'`):
```javascript
{
  "operations": [{
    "entity": "ad_group_ad",
    "operation": "update",
    "resource": {
      "resource_name": "customers/1234567890/adGroupAds/111222333~9876543210",
      "status": "PAUSED"
    }
  }],
  "dry_run": false
}
```

#### Creating Image Assets with File Paths

When creating image assets, you can provide a local file path instead of base64 data:

```javascript
{
  "operations": [{
    "entity": "asset",
    "operation": "create",
    "resource": {
      "name": "My Image Asset",
      "image_file_path": "/path/to/image.png"
    }
  }]
}
```

The server will automatically read the file and convert it to the required base64 format.

#### Creating Campaigns

Campaign creation requires specific fields since Google Ads API v19.2 (September 2025):

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Campaign name |
| `advertising_channel_type` | Yes | Campaign type (SEARCH, DISPLAY, etc.) |
| `campaign_budget` | Yes | Reference to budget resource |
| `bidding strategy` | Yes | One of: `manual_cpc`, `maximize_conversions`, `target_cpa`, etc. |
| `contains_eu_political_advertising` | Auto | Auto-defaults to `DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING` |

**Complete campaign creation example:**
```javascript
{
  "operations": [
    // 1. Create budget first (with temp ID for atomic creation)
    {
      "entity": "campaign_budget",
      "operation": "create",
      "resource": {
        "resource_name": "customers/1234567890/campaignBudgets/-1",
        "name": "My Budget",
        "amount_micros": 10000000,
        "delivery_method": "STANDARD"
      }
    },
    // 2. Create campaign referencing the budget
    {
      "entity": "campaign",
      "operation": "create",
      "resource": {
        "name": "My Search Campaign",
        "advertising_channel_type": "SEARCH",
        "status": "PAUSED",
        "campaign_budget": "customers/1234567890/campaignBudgets/-1",
        "manual_cpc": { "enhanced_cpc_enabled": false },
        "network_settings": {
          "target_google_search": true,
          "target_search_network": true
        }
      }
    }
  ],
  "dry_run": false
}
```

**Supported bidding strategies:**
- `manual_cpc` - Manual cost-per-click
- `maximize_conversions` - Maximize conversions
- `maximize_conversion_value` - Maximize conversion value (with optional `target_roas`)
- `target_cpa` - Target cost-per-acquisition
- `target_spend` - Maximize clicks (target spend)
- `target_impression_share` - Target impression share
- `bidding_strategy` - Reference to portfolio bidding strategy

## Development

```bash
git clone https://github.com/ctrlswing/mcps.git
cd mcps
npm install    # workspaces — installs all servers
npm test       # runs all server tests
```

3 core tools. Dry-run by default. OAuth 2.0 with environment-based credentials.

## Links

- [ctrlswing.com](https://ctrlswing.com) — tools, notes, and e-commerce AI workflows
- [NPM Package](https://www.npmjs.com/package/@ctrlswing/google-ads-mcp)
- [Google Ads API](https://developers.google.com/google-ads/api/docs/start) / [GAQL Reference](https://developers.google.com/google-ads/api/docs/query/overview)
- [X](https://x.com/ctrlswing) / [LinkedIn](https://www.linkedin.com/in/jackson-d-9979a7a0/) / [GitHub](https://github.com/ctrlswing)

## License

MIT
