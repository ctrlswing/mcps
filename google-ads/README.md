# @ctrlswing/google-ads-mcp

[![npm version](https://badge.fury.io/js/@ctrlswing%2Fgoogle-ads-mcp.svg)](https://www.npmjs.com/package/@ctrlswing/google-ads-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

MCP server for Google Ads API v26 with GAQL queries and two-step writes.

Built by Jackson Dean at [ctrlswing](https://ctrlswing.com) — agent-native workflows and tools for e-commerce search and shopping.

Requires Node.js >= 22.12.

## Upgrading from 1.x

- Replace `mutate` with `propose_changes`. Review the returned customer, manager, changes and warnings. To execute an approved change, call `apply_changes` in the same server process with the original arguments and the returned `token`. A restart invalidates outstanding proposals.
- Send a JSON boolean for `partial_failure`. The new default is `false`. Each operation must have a single action. Use the target customer's resource name on updates and removals.
- Read `data.fields` and positional `data.rows` together. Money in micros stays in micros. Check `metadata.query_truncated` before computing totals.
- Specify `login_customer_id` to force a manager. The environment setting is now a preference. Use `describe_resource` for field discovery. The old prompts and static GAQL resource are no longer exposed.

If a write times out or returns no confirmed results, check the live state before proposing another change. A token prevents reusing one proposal. A new proposal can repeat an earlier write.

## What It Does

- **Discover accounts** via `listAccessibleCustomers` and concurrency-limited MCC hierarchy walks, with automatic `login_customer_id` routing reported in every response
- **Inspect schemas live** with `describe_resource` backed directly by `GoogleAdsFieldService`
- **Query anything** with raw GAQL — raw Google Ads API values in compact JSON with accurate truncation detection
- **Propose and apply writes** for any `GoogleAdsService.Mutate` resource — `propose_changes` validates without applying, computes before → after diffs and reversibility, and mints a signed single-use HMAC token; `apply_changes` executes only when the payload, routing, and token match

## Installation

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
| `GOOGLE_ADS_DEFAULT_CUSTOMER_ID` | Default 10-digit account ID for queries and writes (dashes/spaces accepted) |
| `GOOGLE_ADS_READ_ONLY` | Set to `true` to hide and disable `apply_changes`; `propose_changes` stays available for read-only validation |
| `GOOGLE_ADS_MCP_TOKEN_KEY` | Optional HMAC signing key for proposal tokens (defaults to a random key generated at startup; tokens are also bound to the active server instance's in-memory replay ledger so restarts invalidate prior tokens) |
| `GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS` | Proposal token expiry in seconds (default: `900` / 15 minutes) |
| `GOOGLE_ADS_MCP_MAX_QUERY_BYTES` | Maximum UTF-8 byte cap for `query` tool responses (default: `65536` / 64 KB; row-boundary truncation with honest `query_truncated` metadata) |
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

For Codex, add the same server to `~/.codex/config.toml`:

```toml
[mcp_servers.google-ads]
command = "npx"
args = ["-y", "@ctrlswing/google-ads-mcp@latest"]

[mcp_servers.google-ads.env]
GOOGLE_ADS_CLIENT_ID = "your-client-id"
GOOGLE_ADS_CLIENT_SECRET = "your-client-secret"
GOOGLE_ADS_REFRESH_TOKEN = "your-refresh-token"
GOOGLE_ADS_LOGIN_CUSTOMER_ID = "1234567890"
GOOGLE_ADS_READ_ONLY = "true"
```

Remove `GOOGLE_ADS_READ_ONLY` or set to `false` to enable `apply_changes`.

## Tools

### list_accounts

When the customer and manager are known, pass `customer_id` and `login_customer_id` directly to skip discovery.

Discover all accessible Google Ads accounts via `listAccessibleCustomers` and walk reachable MCC hierarchies with bounded concurrency. A failure on one accessible account does not fail the walk. Closed, canceled, and suspended accounts are omitted unless requested (with omitted counts reported in the summary and metadata).

**Parameters:**
- `login_customer_id` (string, optional): MCC account ID to enumerate specifically instead of discovering all accessible hierarchies
- `include_manager_accounts` (boolean, optional): Include manager (MCC) accounts in results (default: `false`)
- `include_closed_accounts` (boolean, optional): Include `CLOSED` and `CANCELED` accounts in results (default: `false`)
- `include_suspended_accounts` (boolean, optional): Include `SUSPENDED` accounts in results (default: `false`)
- `refresh` (boolean, optional): Bypass the 1-hour account discovery cache and re-walk accessible accounts (default: `false`)

**Returns:** Array of account objects with `id`, `name`, `is_manager`, `currency`, `timezone`, `status`, and resolved `login_customer_id` (plus routing metadata).

### Automatic `login_customer_id` routing

For `query`, `propose_changes`, and `apply_changes`, `login_customer_id` is resolved automatically in this order and reported (along with how it was chosen) in every response:
1. Explicit `login_customer_id` parameter (forced).
2. `GOOGLE_ADS_LOGIN_CUSTOMER_ID` env var (preferred — checked first in a single query; unlike 1.2.x, it is no longer forced for accounts outside its hierarchy).
3. The single top-level accessible MCC hierarchy containing the target customer (nested sub-MCCs inside one hierarchy are not ambiguous; if two separate top-level MCCs reach the account, the server refuses and lists the candidates).
4. Direct access to the customer.

### describe_resource

Query `GoogleAdsFieldService` directly (with no account routing) to inspect a resource's fields, data types, enum values, selectable/filterable/sortable/repeated flags, and compatible metric and segment names. Results are cached per process. Unfiltered resources with >40 fields default to compact summary mode (`field_names` + counts) so responses stay below client truncation limits; pass `filter` or `detail: "full"` for full field details (served from cache with 0 API calls).

**Parameters:**
- `resource` (string, required): Resource name matching `^[a-z][a-z0-9_]*$` (e.g. `"campaign"`, `"ad_group"`, `"ad_group_criterion"`)
- `filter` (string, optional): Case-insensitive substring filter applied to field, metric, and segment names
- `detail` (string, optional): `"auto"` (default: summary if unfiltered >40 fields, full otherwise), `"summary"`, or `"full"`
- `include_metrics` (boolean, optional): Include compatible metric names (default: `true` in full mode, `false` in summary mode)
- `include_segments` (boolean, optional): Include compatible segment names (default: `true` in full mode, `false` in summary mode)

### query

Execute any GAQL `SELECT` query. Returns compact tabular JSON (`data.fields` + positional `data.rows` arrays) with Google Ads API enum names (strings) and raw numeric values (no converted dollar duplicates). Automatically appends `PARAMETERS omit_unselected_resource_names=true` unless explicitly set, inserts `LIMIT` before any `PARAMETERS` clause, honors inline `LIMIT`, caps at 10,000 rows, and fetches one extra row within that cap for exact truncation detection.

Money fields in micros (divide by `1,000,000` for account currency): `*_micros` fields and `metrics.average_cpc`, `metrics.average_cpm`, `metrics.average_cpv`, `metrics.average_cpe`, `metrics.average_cost`, `metrics.cost_per_conversion`, `metrics.cost_per_all_conversions`. Value fields like `metrics.conversions_value` are already in account currency.

**Parameters:**
- `customer_id` (string, optional): 10-digit account ID (dashes/spaces accepted)
- `login_customer_id` (string, optional): Explicit MCC account ID
- `query` (string, required): GAQL `SELECT` query
- `limit` (integer, optional): Max rows if query has no `LIMIT` (default: `100`, max: `10000`)

**Example:**
```json
{
  "customer_id": "123-456-7890",
  "query": "SELECT campaign.name, campaign.status, metrics.cost_micros FROM campaign WHERE campaign.status != 'REMOVED' PARAMETERS include_drafts=true",
  "limit": 50
}
```

### propose_changes

Read-only validation and impact analysis for `GoogleAdsService.Mutate` batches (max 100 operations per proposal, `partial_failure` defaults to `false`). Validates against Google with `validate_only=true`; issues no token if validation reports any error. On success, returns a structured result (with published `outputSchema`) and compact text JSON containing:
- **Before → after diffs** for the 14 core entity types (`campaign`, `campaign_budget`, `ad_group`, `ad_group_criterion`, `campaign_criterion`, `ad_group_ad`, `ad`, `bidding_strategy`, `shared_set`, `campaign_shared_set`, `shared_criterion`, `customer_negative_criterion`, `asset_group`, `conversion_action`), with full oneof reads for bidding strategies, account-currency display on money `*_micros` fields (plus non-blocking warnings on `>=10x` or `<=0.1x` jumps); other entity types are marked `diff_status: "unknown"` on updates/removes.
- **Reversibility** from a fixed classification table (`reversible`, `reversible_with_cost` with reason, `irreversible` with reason, or `unknown`), with batch-level `reversibility_counts` and `unknown_diff_count` so unclassified operations are never hidden in mixed batches.
- **Shared impact** for shared budgets, portfolio bidding strategies, shared negative lists (via `campaign_shared_set`), shared assets/asset sets, conversion actions, and account-level changes — reporting how many campaigns are affected and listing up to 10 (with `more_campaigns_count` for the rest).
- **Trailing 30-day spend** in the account's currency (currency code cached per credential+customer; no status filter so paused/removed items still report spend; shared items sum across all campaigns using them; proposal summary caps per-entity detail at 10 and rolls remaining entities into `other_entities`). Any lookup failure reports `"not_available"` rather than failing the proposal.
- **Routing** (`login_customer_id` and `login_customer_source`).
- **Signed single-use HMAC token** bound to the normalized operations, `customer_id`, `login_customer_id`, `partial_failure`, and expiry (15 minutes by default).

**Parameters:**
- `customer_id` (string, optional): 10-digit customer ID (dashes/spaces accepted)
- `login_customer_id` (string, optional): Explicit MCC account ID
- `operations` (array, required): 1–100 operations in standard (`{ create/update/remove }`) or Opteo (`{ entity, operation, resource }`) format
- `partial_failure` (boolean, optional): Enable partial failure mode (default: `false`)

### apply_changes

Destructive execution of a previously validated proposal. Verifies the HMAC token in constant time against the exact normalized operations, `customer_id`, resolved `login_customer_id`, `partial_failure`, and expiry, then records the token as used **before** sending the write so retries cannot duplicate writes. Returns the changed `resource_name` and `id` for each operation (which can be inspected in Google's change history). Hidden when `GOOGLE_ADS_READ_ONLY=true`.

**Parameters:**
- `customer_id` (string, optional): 10-digit customer ID (must match proposal)
- `login_customer_id` (string, optional): Explicit MCC ID (must resolve to the token's `login_customer_id`)
- `operations` (array, required): Exact operations validated by `propose_changes`
- `token` (string, required): Single-use token returned by `propose_changes`
- `partial_failure` (boolean, optional): Must match the setting used in `propose_changes` (default: `false`)

#### Working with Responsive Search Ads (RSAs)

| Resource | Entity | Use Case |
|----------|--------|----------|
| `customers/{id}/ads/{ad_id}` | `ad` | Update ad **content** (headlines, descriptions, URLs) |
| `customers/{id}/adGroupAds/{ad_group_id}~{ad_id}` | `ad_group_ad` | Change ad **status** (pause, enable, remove) |

#### Creating Image Assets with File Paths

For `IMAGE` asset creates, pass an absolute `image_file_path` (JPEG/PNG, max 5MB) and the server reads, validates, and base64-encodes it automatically:

```json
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

#### Creating Campaigns

Campaign creation requires explicit values for both bidding strategy and EU political advertising declaration (the server refuses campaign creates that omit `contains_eu_political_advertising`):

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Campaign name |
| `advertising_channel_type` | Yes | Campaign type (`SEARCH`, `SHOPPING`, `PERFORMANCE_MAX`, etc.) |
| `campaign_budget` | Yes | Reference to budget resource (supports temp IDs like `/-1`) |
| `bidding strategy` | Yes | One of: `manual_cpc`, `maximize_conversions`, `maximize_conversion_value`, `target_cpa`, `target_roas`, `target_spend`, `target_impression_share`, `bidding_strategy`, etc. |
| `contains_eu_political_advertising` | Yes | Explicitly `CONTAINS_EU_POLITICAL_ADVERTISING` or `DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING` |

Temporary negative resource IDs (`/-1`, `/-2`, `~-1`) are preserved on `create` operations across all entities for atomic multi-resource creation (budgets + campaigns, campaigns + PMax asset groups + assets, shared sets + criteria + links).

## Resources

- `metrics://definitions` — Factual Google Ads metrics definitions, units, and formulas. (Use `describe_resource` for live GAQL schema inspection.)

## Development

```bash
git clone https://github.com/ctrlswing/mcps.git
cd mcps
npm install              # workspaces — installs all servers
npm test -w google-ads   # run Google Ads MCP tests
```

For batch reporting, import `queryRows` from `@ctrlswing/google-ads-mcp`. It accepts the same arguments as `query` and returns flat row objects without the MCP byte cap. Check `truncated` before computing totals. At the 10,000-row ceiling it flags a full page conservatively. Use `redactSecrets` before logging errors.

## Links

- [ctrlswing.com](https://ctrlswing.com) — tools, notes, and e-commerce AI workflows
- [NPM Package](https://www.npmjs.com/package/@ctrlswing/google-ads-mcp)
- [Google Ads API](https://developers.google.com/google-ads/api/docs/start) / [GAQL Reference](https://developers.google.com/google-ads/api/docs/query/overview)
- [X](https://x.com/ctrlswing) / [LinkedIn](https://www.linkedin.com/in/jackson-d-9979a7a0/) / [GitHub](https://github.com/ctrlswing)

## License

MIT
