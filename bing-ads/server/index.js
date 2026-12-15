#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';

import { validateEnvironment } from './auth.js';
import { listAccounts } from './tools/list-accounts.js';
import { listProducts } from './tools/list-products.js';
import { listStores } from './tools/list-stores.js';
import { ENTITY_TYPES, getEditorialReasons } from './tools/editorial.js';
import { mutate, MUTATE_TOOL } from './tools/mutate.js';
import { PREDEFINED_DATE_RANGES, readOnlyEnabled } from './utils/validation.js';
import { redactSecrets } from './utils/response-format.js';
import { ENTITY_OPTIONS, query } from './tools/query-campaigns.js';
import { AGGREGATION_OPTIONS, REPORT_TYPES, report } from './tools/report.js';
import { getPromptsList, renderPrompt } from './prompts/templates.js';
import { getResourcesList, readResource } from './resources/index.js';

export { queryEntities } from './tools/query-campaigns.js';

const { version: SERVER_VERSION } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);
const SERVER_NAME = 'bing-ads-mcp';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const customer = { ...id, description: 'Manager ID. Defaults to BING_ADS_CUSTOMER_ID.' };
const context = {
  customer_id: customer,
  account_id: { ...id, description: 'Advertising account ID. Defaults to BING_ADS_ACCOUNT_ID.' }
};

function readTool(name, description, properties, required = []) {
  return {
    name, description,
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties, required, additionalProperties: false }
  };
}

const READ_TOOLS = [
  readTool('list_accounts', 'Discover accessible Microsoft Advertising accounts when IDs are unknown.',
    { customer_id: customer }),
  readTool('list_products', 'List Merchant Center products with landing URLs, titles, prices, availability and offer IDs.', {
    store_id: { ...id, description: 'Merchant Center store ID' },
    max_results: { type: 'integer', minimum: 1, maximum: 250, default: 250 },
    start_token: { type: 'string', description: 'Pagination token from a prior list_products response' }
  }, ['store_id']),
  readTool('list_stores', 'Find Merchant Center store IDs for list_products.', context),
  readTool('query', 'Read account structure, statuses, budgets, bids and match types. Use report for performance metrics.', {
    ...context,
    entity: { type: 'string', enum: ENTITY_OPTIONS },
    campaign_id: { ...id, description: 'Required for ad_groups' },
    ad_group_id: { ...id, description: 'Required for keywords and ads' },
    campaign_type: {
      type: 'string',
      description: 'Comma-separated types. Defaults to Search, Shopping, DynamicSearchAds, Audience and PerformanceMax. Specify Hotel or App explicitly.'
    }
  }, ['entity']),
  readTool('report', 'Read performance metrics including impressions, clicks, spend and conversions as parsed CSV rows.', {
    ...context,
    report_type: { type: 'string', enum: REPORT_TYPES },
    columns: { type: 'array', items: { type: 'string' }, description: 'Optional report columns' },
    date_range: { type: 'string', enum: PREDEFINED_DATE_RANGES, default: 'LastSevenDays' },
    aggregation: { type: 'string', enum: AGGREGATION_OPTIONS, default: 'Daily' },
    limit: { type: 'integer', minimum: 1, default: 100, description: 'Maximum rows returned, capped at 10000' }
  }, ['report_type']),
  readTool('get_editorial_reasons', 'Read rejection reasons, affected countries and terms for disapproved ads or keywords.', {
    ...context,
    entity_type: { type: 'string', enum: ENTITY_TYPES },
    entity_ids: {
      type: 'array', minItems: 1, maxItems: 1000,
      items: {
        type: 'object', properties: { entity_id: id, ad_group_id: id },
        required: ['entity_id', 'ad_group_id'], additionalProperties: false
      }
    }
  }, ['entity_type', 'entity_ids'])
];

export function getTools({ readOnly = readOnlyEnabled() } = {}) {
  return readOnly ? READ_TOOLS : [...READ_TOOLS, MUTATE_TOOL];
}

export const handlers = {
  list_accounts: listAccounts, query, list_products: listProducts, list_stores: listStores,
  report, mutate, get_editorial_reasons: getEditorialReasons
};

async function main() {
  const { valid, missing } = validateEnvironment();
  if (!valid) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, prompts: {}, resources: {} } }
  );
  const tools = getTools();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (!tools.some(tool => tool.name === params.name)) throw new Error('Unknown or disabled tool');
      return await handlers[params.name](params.arguments ?? {});
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: redactSecrets(error.message) }] };
    }
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: getPromptsList() }));
  server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => renderPrompt(params.name, params.arguments || {}));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: getResourcesList() }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => readResource(params.uri));
  await server.connect(new StdioServerTransport());
  console.error(`${SERVER_NAME} v${SERVER_VERSION} started`);
}

// Importing the handlers from another MCP host must never start stdio or exit.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('Fatal error:', redactSecrets(error.message));
    process.exitCode = 1;
  });
}
