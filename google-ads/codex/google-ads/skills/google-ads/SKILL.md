---
name: google-ads
description: Inspect Google Ads accounts, report on campaign performance with GAQL, and validate or apply requested changes through the Channel47 Google Ads MCP tools.
---

# Google Ads

Use the plugin's `list_accounts`, `query`, and `mutate` tools. Discover their actual
names in the current session; do not assume the namespace or use a different
Google identity because its tools are available.

## Account routing

- Use the named connection and brand specified by the user or the current project.
  Resolve the intended customer and manager account (MCC) from that context.
- Use `list_accounts` to find or verify the target when needed. Its
  `login_customer_id` chooses the MCC to enumerate; it does not switch Google identities.
- Pass `customer_id` explicitly on every query and mutation. Pass
  `login_customer_id` explicitly when using an MCC. IDs contain digits without dashes.
- If the identity or target remains ambiguous, ask before accessing account data.
  An authentication or permission error is not a reason to try an unrelated profile.

## Reporting

`query` accepts GAQL `SELECT`, with `limit` defaulting to 100 and capped at 10,000.
Start with a bounded report for the user's account and period; request only the
fields needed. State when row limits or segmentation prevent an account-wide total.

Use the account's reporting timezone and currency. Cost and bid fields ending in
`_micros` divide by 1,000,000. Calculate CPA and ROAS from summed numerators and
denominators, handle zero denominators, and keep conversion definitions consistent
between comparison periods. Do not interpret a low-volume segment or recent
conversion lag as proven wasted spend.

For a campaign overview, select `campaign.id`, `campaign.name`, `campaign.status`,
`metrics.impressions`, `metrics.clicks`, `metrics.cost_micros`, `metrics.conversions`,
and `metrics.conversions_value` from `campaign`, with an explicit date filter.
Read the current Google Ads field reference when uncertain about field/resource
compatibility. Tie conclusions to returned data, dates, account, and currency.

## Changes

`mutate` defaults to `dry_run: true`. A request to review performance or propose
changes does not authorize applying them. Carry forward explicit authorization
already given for concrete changes; do not add repeated approval checkpoints.

1. Read the current resources and assemble only the requested operations.
2. Validate the exact batch with `dry_run: true`. A successful dry run makes no changes.
3. Apply with `dry_run: false` only within the user's authorized scope. Resolve
   any material ambiguity in target, budget, or proposed behavior first.
4. Inspect individual results and partial failures. Re-query affected resources
   to verify the outcome. After a timeout or ambiguous response, check state
   before retrying; a request may already have succeeded.

Prefer the explicit operation format:
`{ "entity": "campaign", "operation": "update", "resource": { "resource_name": "...", "status": "PAUSED" } }`.
The server also accepts supported standard operation forms; follow its schema.
Use `partial_failure: false` for batches that must succeed together, including
temporary-ID dependencies. Never infer authorization to increase spend from a
request to diagnose performance.

For responsive search ads, content updates use `ad` resources (`.../ads/...`);
status changes use `ad_group_ad` resources (`.../adGroupAds/...`). Image asset
creation can use an absolute `image_file_path`; use the user's intended file.

If `mutate` is absent, the connection may use `GOOGLE_ADS_READ_ONLY=true`. Respect
that mode; report the limitation instead of changing the connection implicitly.

## Connection setup

Read [the plugin README](../../README.md) when credentials, installation, or the
launcher need attention. `node scripts/run.mjs --check` checks local configuration
without exposing values or making an API call. Keep credentials and account
settings in the user's private configuration, outside the plugin and its archive.
