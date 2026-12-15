/**
 * MCP tool definitions and server instructions for Google Ads MCP Server
 */

import { PROPOSE_CHANGES_OUTPUT_SCHEMA } from './propose-changes.js';
import { MAX_OPERATIONS_PER_PROPOSAL } from '../utils/operation-transform.js';

export const SERVER_INSTRUCTIONS =
  'Google Ads MCP server. Call list_accounts first to discover 10-digit customer IDs (dashes/spaces accepted). ' +
  'Use describe_resource to inspect field types, enums, and compatible metrics/segments. ' +
  'query returns raw Google Ads API values (no automatic micros conversion; see query description). ' +
  'Writes are two-step: validate and review impact with propose_changes, then pass the exact operations and single-use token to apply_changes.';

export const ALL_TOOLS = [
  {
    name: 'list_accounts',
    description: 'Discover accessible Google Ads accounts across all reachable MCCs and direct accounts. Omits closed, canceled, and suspended accounts unless requested (reporting omitted counts).',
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
        include_suspended_accounts: {
          type: 'boolean',
          description: 'Include SUSPENDED accounts',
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
    description: 'Execute a GAQL SELECT query and return compact tabular JSON (data.fields + positional data.rows arrays) with enum names (strings) and raw Google Ads API numeric values. Auto-adds PARAMETERS omit_unselected_resource_names=true unless set. Fields in micros (divide by 1,000,000): *_micros and metrics.average_cpc, average_cpm, average_cpv, average_cpe, average_cost, cost_per_conversion, cost_per_all_conversions. Value fields like conversions_value are already in account currency.',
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
    name: 'propose_changes',
    description: `Validate write operations without applying, compute factual before->after diffs, reversibility, shared-campaign impact, and trailing 30-day spend, and return a signed single-use token (expires in 15m). Max ${MAX_OPERATIONS_PER_PROPOSAL} ops/proposal; partial_failure defaults to false. Formats: standard ({ create/update/remove }) or Opteo ({ entity, operation, resource }). Campaign creates require explicit contains_eu_political_advertising and a bidding strategy. IMAGE asset creates accept absolute image_file_path (JPEG/PNG, max 5MB).`,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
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
          description: 'Explicit MCC ID (optional; auto-resolved and bound into the token).'
        },
        operations: {
          type: 'array',
          description: `Operations to validate (1..${MAX_OPERATIONS_PER_PROPOSAL}) in standard or Opteo format.`,
          items: {
            type: 'object'
          }
        },
        partial_failure: {
          type: 'boolean',
          description: 'Allow partial batch failures (default: false — all-or-nothing)',
          default: false
        }
      },
      required: ['operations']
    },
    outputSchema: PROPOSE_CHANGES_OUTPUT_SCHEMA,
  },
  {
    name: 'apply_changes',
    description: 'Apply previously proposed changes using the exact operations and single-use signed token from propose_changes. Refuses on payload/account/routing/partial_failure mismatch, expiry, or token reuse. Returns changed resource names and IDs.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'string',
          description: '10-digit customer ID (must match the proposed customer_id)'
        },
        login_customer_id: {
          type: 'string',
          description: 'Explicit MCC ID (must resolve to the same login_customer_id bound in the token)'
        },
        operations: {
          type: 'array',
          description: 'Exact operations validated by propose_changes',
          items: {
            type: 'object'
          }
        },
        token: {
          type: 'string',
          description: 'Signed single-use token returned by propose_changes'
        },
        partial_failure: {
          type: 'boolean',
          description: 'Must match the partial_failure setting used in propose_changes (default: false)',
          default: false
        }
      },
      required: ['operations', 'token']
    }
  }
];

/**
 * Return exposed tool definitions for the given mode.
 * In read-only mode (GOOGLE_ADS_READ_ONLY=true), apply_changes is hidden while
 * propose_changes remains available for validation and impact review.
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Array}
 */
export function getTools({ readOnly = false } = {}) {
  return readOnly ? ALL_TOOLS.filter(t => t.name !== 'apply_changes') : ALL_TOOLS;
}
