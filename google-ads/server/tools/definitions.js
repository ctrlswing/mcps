/**
 * MCP tool definitions and server instructions for Google Ads MCP Server
 */

export const SERVER_INSTRUCTIONS =
  'Google Ads MCP server. Call list_accounts first to discover 10-digit customer IDs (dashes/spaces accepted). ' +
  'Use describe_resource to inspect field types, enums, and compatible metrics/segments before building queries or writes. ' +
  'query returns raw Google Ads API values (no automatic micros conversion; see query description). ' +
  'Validate writes with dry_run=true before applying mutations.';

export const ALL_TOOLS = [
  {
    name: 'list_accounts',
    description: 'Discover accessible Google Ads accounts across all reachable MCCs and direct accounts. Omits closed/canceled accounts unless requested.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        login_customer_id: {
          type: 'string',
          description: 'Optional MCC ID to enumerate specifically instead of discovering all accessible accounts.'
        },
        include_manager_accounts: {
          type: 'boolean',
          description: 'Include manager (MCC) accounts',
          default: false
        },
        include_closed_accounts: {
          type: 'boolean',
          description: 'Include CLOSED and CANCELED accounts',
          default: false
        },
        refresh: {
          type: 'boolean',
          description: 'Bypass the 1-hour account cache and re-discover accessible accounts',
          default: false
        }
      }
    }
  },
  {
    name: 'query',
    description: 'Execute a GAQL SELECT query and return raw Google Ads API values as compact JSON. Fields in micros (divide by 1,000,000): *_micros fields and metrics.average_cpc, average_cpm, average_cpv, average_cpe, average_cost, cost_per_conversion, cost_per_all_conversions. Value fields like conversions_value are already in account currency.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'string',
          description: '10-digit account ID (dashes/spaces allowed; optional if default env var is set)'
        },
        login_customer_id: {
          type: 'string',
          description: 'Explicit MCC ID (optional; auto-resolved if omitted, preferring GOOGLE_ADS_LOGIN_CUSTOMER_ID).'
        },
        query: {
          type: 'string',
          description: 'GAQL SELECT query string'
        },
        limit: {
          type: 'integer',
          description: 'Max rows to return if query has no LIMIT (default: 100, max: 10000)',
          default: 100
        }
      },
      required: ['query']
    }
  },
  {
    name: 'describe_resource',
    description: 'Inspect a Google Ads resource schema via GoogleAdsFieldService (cached per process, no account routing). Returns full types/enums/flags/metrics/segments when filtered or <=40 fields; large unfiltered resources default to field names + counts.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        resource: {
          type: 'string',
          description: 'Resource name matching ^[a-z][a-z0-9_]*$ (e.g. "campaign", "ad_group")'
        },
        filter: {
          type: 'string',
          description: 'Case-insensitive substring filter for field, metric, and segment names'
        },
        detail: {
          type: 'string',
          enum: ['auto', 'summary', 'full'],
          description: 'auto (summary if unfiltered >40 fields), summary (names only), or full',
          default: 'auto'
        },
        include_metrics: {
          type: 'boolean',
          description: 'Include compatible metric names (default: true in full, false in summary)'
        },
        include_segments: {
          type: 'boolean',
          description: 'Include compatible segment names (default: true in full, false in summary)'
        }
      },
      required: ['resource']
    }
  },
  {
    name: 'mutate',
    description: `Execute write operations via GoogleAdsService.Mutate (dry_run=true by default).

Formats:
1. Standard: { "update": { "resource_name": "customers/123/campaigns/456", "status": "PAUSED" } }, { "create": {...} }, { "remove": "customers/123/labels/789" }
2. Opteo: { "entity": "campaign", "operation": "update", "resource": {...} }

Campaign creates require explicit contains_eu_political_advertising and a bidding strategy.
For IMAGE assets, pass absolute 'image_file_path' (JPEG/PNG, max 5MB) to auto-encode base64.`,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'string',
          description: '10-digit customer ID (dashes/spaces allowed; optional if default env var is set)'
        },
        login_customer_id: {
          type: 'string',
          description: 'Explicit MCC ID (optional; auto-resolved if omitted, preferring GOOGLE_ADS_LOGIN_CUSTOMER_ID).'
        },
        operations: {
          type: 'array',
          description: 'Mutation operations in standard ({ create/update/remove }) or Opteo ({ entity, operation, resource }) format.',
          items: {
            type: 'object'
          }
        },
        partial_failure: {
          type: 'boolean',
          description: 'Enable partial failure mode (default: true)',
          default: true
        },
        dry_run: {
          type: 'boolean',
          description: 'Validate only, do not execute (default: true)',
          default: true
        }
      },
      required: ['operations']
    }
  }
];

/**
 * Return exposed tool definitions for the given mode.
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Array}
 */
export function getTools({ readOnly = false } = {}) {
  return readOnly ? ALL_TOOLS.filter(t => t.name !== 'mutate') : ALL_TOOLS;
}
