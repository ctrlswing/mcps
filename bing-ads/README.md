# @ctrlswing/bing-ads-mcp

[![npm version](https://badge.fury.io/js/@ctrlswing%2Fbing-ads-mcp.svg)](https://www.npmjs.com/package/@ctrlswing/bing-ads-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

MCP server for Microsoft Advertising (Bing Ads) via REST APIs. Query campaigns, pull performance reports, read Merchant Center product feeds, and mutate entities with dry-run safety built in.

Built by Jackson Dean at [ctrlswing](https://ctrlswing.com) — agent-native workflows and tools for e-commerce search and shopping.

## What It Does

- **List accounts** under a customer ID with status and pause reason
- **List Merchant Center products** with feed URLs, pricing, and availability
- **Query entities** — campaigns, ad groups, keywords, ads with normalized output
- **Pull reports** — campaign, ad group, keyword, ad, search query, account, asset group performance with configurable date ranges and aggregation
- **Preview or apply changes** to campaigns, ad groups, keywords, ads and negative keywords

## Installation

Use Node.js 20 or later. Node.js 22.12+ runs both ctrlswing Ads servers.

### Standalone Use

```bash
npx @ctrlswing/bing-ads-mcp@latest
```

Or install globally:

```bash
npm install -g @ctrlswing/bing-ads-mcp
bing-ads-mcp
```

## Configuration

### Required

| Variable | Description |
|----------|-------------|
| `BING_ADS_DEVELOPER_TOKEN` | Microsoft Advertising API Developer Token |
| `BING_ADS_CLIENT_ID` | OAuth 2.0 Client ID from Azure AD |
| `BING_ADS_REFRESH_TOKEN` | OAuth refresh token with `msads.manage` and `offline_access`. Optional if the token store already contains a token. |

### Optional

| Variable | Description |
|----------|-------------|
| `BING_ADS_CLIENT_SECRET` | OAuth 2.0 Client Secret (required for confidential client apps, omit for public client apps) |
| `BING_ADS_CUSTOMER_ID` | Default Customer ID |
| `BING_ADS_ACCOUNT_ID` | Default Account ID |
| `BING_ADS_READ_ONLY` | Set to `true` to hide and disable `mutate`. Omit or set to `false` to enable it. |
| `BING_ADS_TOKEN_STORE` | Absolute path to a private JSON file containing a `refresh_token` string. Keep it outside the repository. |

For a local token store, use a private directory that already exists. A stored value takes precedence over the environment token. To initialize a missing file, set the environment token for the first refresh. When Microsoft rotates the token, the server replaces the file atomically with owner-only permissions. If the configured store is invalid or cannot be written, the request stops before contacting the ads API. Without a store, rotations last for the current process only.

## Tools

### list_accounts

List accessible Microsoft Advertising accounts. When you know the manager and account, pass `customer_id` and `account_id` directly to skip discovery.

**Parameters:**
- `customer_id` (string, optional): Uses default if set

**Returns:** Array of account objects with ID, name, number, status, and pause reason.

### query

Query entity data from Campaign Management API.

**Parameters:**
- `entity` (string, required): `campaigns`, `ad_groups`, `keywords`, or `ads`
- `account_id` (string, optional): Account ID
- `customer_id` (string, optional): Customer ID
- `campaign_id` (string): Required when querying `ad_groups`
- `ad_group_id` (string): Required when querying `keywords` or `ads`
- `campaign_type` (string, optional): Filter campaigns by type. When omitted, defaults to `Search`, `Shopping`, `DynamicSearchAds`, `Audience`, and `PerformanceMax` (pass `Hotel` or `App` explicitly to query those types)

**Example:**
```json
{
  "entity": "campaigns",
  "account_id": "123456789"
}
```

### list_stores

List Microsoft Merchant Center stores accessible to the account (use this to find `store_id` values for `list_products` and Shopping campaign creation).

**Parameters:**
- `account_id` (string, optional)
- `customer_id` (string, optional)

### list_products

List products from a Microsoft Merchant Center store via Content API.

**Parameters:**
- `store_id` (string, required): Merchant Center store ID
- `max_results` (integer, optional): Page size (1-250, default: 250)
- `start_token` (string, optional): Pagination token from previous response

**Returns:** Array of products with `link`, `title`, `price`, `availability`, `offer_id`, and related feed attributes.

**Example:**
```json
{
  "store_id": "12345",
  "max_results": 100
}
```

### get_editorial_reasons

Fetch editorial disapproval reasons for ads or keywords.

**Parameters:**
- `entity_type` (string, required): `Ad` or `Keyword`
- `entity_ids` (array, required): Array of `{ entity_id, ad_group_id }` objects
- `account_id` (string, optional)
- `customer_id` (string, optional)

### report

Generate performance reports with configurable date ranges, aggregation, and column selection. Handles the full async lifecycle: submit, poll, download, ZIP extract, CSV parse.

**Parameters:**
- `report_type` (string, required): `campaign`, `ad_group`, `keyword`, `ad`, `search_query`, `account`, or `asset_group`
- `account_id` (string, optional)
- `customer_id` (string, optional)
- `date_range` (string): Predefined range — `Today`, `Yesterday`, `LastSevenDays`, `ThisWeek`, `LastWeek`, `Last14Days`, `Last30Days`, `LastFourWeeks`, `ThisMonth`, `LastMonth`, `LastThreeMonths`, `LastSixMonths`, `ThisYear`, `LastYear` (default: `LastSevenDays`)
- `aggregation` (string, optional): `Summary`, `Daily`, `Weekly`, `Monthly`, or `Hourly` (default: Daily)
- `columns` (array, optional): Custom column list (sensible defaults per report type)
- `limit` (positive integer, optional) defaults to 100 and is capped at 10,000.

Time-series reports include `TimePeriod` so Microsoft honors the requested aggregation. Omit this column for `Summary`. If `metadata.truncated` is true, increase the limit or narrow the reporting period before totaling rows.

**Example:**
```json
{
  "report_type": "search_query",
  "account_id": "123456789",
  "date_range": "Last30Days",
  "aggregation": "Summary"
}
```

### mutate

Preview changes locally by default. The preview shows the same request batches used for execution and makes no Microsoft API call. Only the JSON boolean `dry_run: false` sends changes. Confirm the manager, account and operations before executing.

**Parameters:**
- `operations` (array, required): Mutation operations
- `account_id` (string, optional)
- `customer_id` (string, optional)
- `partial_failure` (boolean, optional) defaults to `true`. Set it to `false` to stop sending later groups after an error. Earlier groups and successful items in a partially failed batch can still be applied.
- `dry_run` (boolean, optional): Validate without executing (default: true)

**Supported entities:** campaigns, ad_groups, keywords, ads, negative_keywords

Campaigns, ad groups, ads and keywords support create, update and remove. Negative keywords support create and remove. Use positive decimal IDs, with large IDs passed as strings.

- For Shopping campaigns, use `Settings` with a `ShoppingSetting`, `StoreId` and `Priority`. Standard Shopping accepts 0, 1 or 2, or Low, Medium or High. Smart Shopping uses 3. Performance Max uses 4 when a shopping priority is specified.
- For negative keywords, supply `entity_type` (Campaign or AdGroup) and `entity_id`. Include `Text` and `MatchType` (Exact or Phrase) for creates, or the keyword's `Id` for removals.
- Check the per-operation results and the succeeded, failed and skipped counts before retrying. If a request times out, verify live state first.

Each operation object has `entity` plus one action key (`create`, `update`, or `remove`) whose value is the payload object.

**Example:**
```json
{
  "operations": [
    {
      "entity": "campaigns",
      "update": {
        "Id": "123456789",
        "Status": "Paused"
      }
    }
  ],
  "dry_run": true
}
```

## Development

```bash
git clone https://github.com/ctrlswing/mcps.git
cd mcps
npm install    # workspaces — installs all servers
npm test -w bing-ads
```

Node hosts can import `getTools` and `handlers` from `@ctrlswing/bing-ads-mcp` without starting a stdio server. Dispatch only names returned by `getTools` for your mode. For reporting, `queryEntities` returns native records in `data`, including the complete campaign bidding scheme.

## Links

- [ctrlswing.com](https://ctrlswing.com) — tools, notes, and e-commerce AI workflows
- [NPM Package](https://www.npmjs.com/package/@ctrlswing/bing-ads-mcp)
- [Microsoft Advertising API](https://learn.microsoft.com/en-us/advertising/guides/?view=bingads-13)
- [X](https://x.com/ctrlswing) / [LinkedIn](https://www.linkedin.com/in/jackson-d-9979a7a0/) / [GitHub](https://github.com/ctrlswing)

## License

MIT
