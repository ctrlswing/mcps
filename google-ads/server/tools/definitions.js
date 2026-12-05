/**
 * MCP tool definitions for Google Ads MCP Server
 */

export const ALL_TOOLS = [
  {
    name: 'list_accounts',
    description: 'List all accessible Google Ads accounts under the authenticated user or MCC. Use this first to find account IDs before running other tools.',
    inputSchema: {
      type: 'object',
      properties: {
        login_customer_id: {
          type: 'string',
          description: 'MCC account ID to authenticate through (overrides GOOGLE_ADS_LOGIN_CUSTOMER_ID env var). Use when accessing accounts under a different MCC than the default.'
        },
        include_manager_accounts: {
          type: 'boolean',
          description: 'Include manager (MCC) accounts in results',
          default: false
        }
      }
    }
  },
  {
    name: 'query',
    description: 'Execute any GAQL SELECT query. Returns clean JSON results. Mutations are blocked - use mutate tool for write operations.',
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'string',
          description: 'Google Ads account ID (optional, uses default if not specified)'
        },
        login_customer_id: {
          type: 'string',
          description: 'MCC account ID to authenticate through (overrides GOOGLE_ADS_LOGIN_CUSTOMER_ID env var). Use when accessing accounts under a different MCC than the default.'
        },
        query: {
          type: 'string',
          description: 'Full GAQL query string (SELECT only)'
        },
        limit: {
          type: 'integer',
          description: 'Maximum rows to return (default: 100, max: 10000)',
          default: 100
        }
      },
      required: ['query']
    }
  },
  {
    name: 'mutate',
    description: `Execute write operations using GoogleAdsService.Mutate. Default dry_run=true for safety.

Supports two operation formats:

1. Standard Google Ads format (auto-transformed):
   { "update": { "resource_name": "customers/123/campaigns/456", "status": "PAUSED" } }
   { "create": { "ad_group": "customers/123/adGroups/456", "keyword": {...} } }
   { "remove": "customers/123/labels/789" }

2. Opteo library format:
   { "entity": "campaign", "operation": "update", "resource": { "resource_name": "...", "status": "PAUSED" } }

Entity types are auto-inferred from resource_name patterns for updates/removes.

Asset Uploads:
For IMAGE assets, use 'image_file_path' with an absolute file path:
   { "entity": "asset", "operation": "create", "resource": { "name": "My Image", "type": "IMAGE", "image_file_path": "/path/to/image.jpg" } }

- Tool automatically reads, validates, and base64-encodes the file
- Supported formats: JPEG (.jpg, .jpeg), PNG (.png with valid headers)
- Maximum file size: 5MB
- Paths must be absolute (e.g., /Users/name/image.jpg or C:\\Users\\name\\image.jpg)`,
    inputSchema: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'string',
          description: 'Google Ads customer ID (optional, uses default if not specified)'
        },
        login_customer_id: {
          type: 'string',
          description: 'MCC account ID to authenticate through (overrides GOOGLE_ADS_LOGIN_CUSTOMER_ID env var). Use when accessing accounts under a different MCC than the default.'
        },
        operations: {
          type: 'array',
          description: 'Array of mutation operations. Supports standard format ({ create/update/remove: ... }) or Opteo format ({ entity, operation, resource }).',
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
