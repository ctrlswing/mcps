---
name: google-ads
description: Inspect Google Ads accounts, discover fields, report on campaign performance with GAQL, and propose or apply requested changes through the ctrlswing Google Ads MCP tools.
---

# Google Ads

Use the plugin's `list_accounts`, `describe_resource`, `query`, `propose_changes`, and `apply_changes` tools. Discover their actual names in the current session; do not assume the namespace or use a different Google identity because its tools are available.

## Account routing

- Use the named connection and brand specified by the user or the current project. Resolve the intended customer and manager account (MCC) from that context.
- Use `list_accounts` to discover accessible accounts across all reachable MCCs and direct accounts. Closed and canceled accounts are omitted unless `include_closed_accounts: true` is passed.
- Pass `customer_id` explicitly on every query and change (10 digits; dashes or spaces are accepted).
- `login_customer_id` is auto-resolved (preferring `GOOGLE_ADS_LOGIN_CUSTOMER_ID` when the customer is under that MCC) and reported in every response. If two separate top-level MCCs reach the same customer, the server refuses and lists the candidates — pass `login_customer_id` explicitly to disambiguate.
- If the identity or target remains ambiguous, ask before accessing account data. An authentication or permission error is not a reason to try an unrelated profile.

## Schema discovery & reporting

- Call `describe_resource` before guessing unfamiliar fields, enums, metrics, or segments. Pass `filter` (e.g. `"bidding"`, `"status"`, `"cost"`) to keep output compact.
- `query` executes GAQL `SELECT` queries, returns raw Google Ads API values in compact JSON, honors inline `LIMIT`, inserts `LIMIT` before `PARAMETERS`, defaults to 100 rows, and caps at 10,000 rows.
- Money fields are returned raw (no automatic dollar conversion): `*_micros` fields plus `metrics.average_cpc`, `metrics.average_cpm`, `metrics.average_cpv`, `metrics.average_cpe`, `metrics.average_cost`, `metrics.cost_per_conversion`, and `metrics.cost_per_all_conversions` are in micros (divide by 1,000,000). Conversion value fields (`metrics.conversions_value`, `metrics.all_conversions_value`) are already in account currency.
- Use the account's reporting timezone and currency. Calculate CPA and ROAS from summed numerators and denominators, handle zero denominators, and keep conversion definitions consistent between comparison periods. Do not filter out paused/removed entities when computing historical spend totals.
- Tie conclusions to returned data, dates, account, and currency.

## Changes (propose then apply)

Writes are split into two tools: `propose_changes` (read-only validation + impact summary + single-use token) and `apply_changes` (destructive write). A request to review performance or propose changes does not authorize applying them. Carry forward explicit authorization already given for concrete changes; do not add repeated approval checkpoints.

1. Read the current resources and assemble only the requested operations (max 100 per proposal; `partial_failure` defaults to `false` for all-or-nothing batches).
2. Call `propose_changes`. Review the returned before → after diffs, reversibility classification, shared-campaign impact, trailing 30-day spend, and resolved `login_customer_id`. No token is issued if Google validation reports an error.
3. Call `apply_changes` with the exact same `customer_id`, `operations`, `partial_failure`, and `token` (valid for 15 minutes by default, single-use) only within the user's authorized scope. Resolve any material ambiguity in target, budget, or proposed behavior first.
4. Tokens are consumed before the write is sent: never retry a timed-out `apply_changes` blindly. Query current state first, then call `propose_changes` again if a write is still needed.

Prefer the explicit operation format:
`{ "entity": "campaign", "operation": "update", "resource": { "resource_name": "...", "status": "PAUSED" } }`.
Standard `{ create/update/remove }` operations are also normalized. Campaign creates require an explicit `contains_eu_political_advertising` value (`CONTAINS_EU_POLITICAL_ADVERTISING` or `DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING`) and a bidding strategy. Temporary negative resource IDs (`/-1`, `/-2`) are preserved on creates for atomic multi-resource batches.

For responsive search ads, content updates use `ad` resources (`.../ads/...`); status changes use `ad_group_ad` resources (`.../adGroupAds/...`). Image asset creation can use an absolute `image_file_path` (JPEG/PNG, max 5MB).

If `apply_changes` is absent, the connection uses `GOOGLE_ADS_READ_ONLY=true` (`propose_changes` stays available for dry-run validation). Respect that mode; report the limitation instead of changing the connection implicitly.

## Connection setup

Read [the plugin README](../../README.md) when credentials, installation, or the launcher need attention. `node scripts/run.mjs --check` checks local configuration without exposing values or making an API call. Keep credentials and account settings in the user's private configuration, outside the plugin and its archive.
