#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatWithOptions } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { validateEnvironment } from './auth.js';
import { readOnlyEnabled } from './utils/validation.js';

import { getTools, SERVER_INSTRUCTIONS } from './tools/definitions.js';
import { listAccounts } from './tools/list-accounts.js';
import { runGaqlQuery } from './tools/gaql-query.js';
import { describeResource } from './tools/describe-resource.js';
import { proposeChanges } from './tools/propose-changes.js';
import { applyChanges } from './tools/apply-changes.js';
import { formatError, redactSecrets } from './utils/response-format.js';

import { getResourcesList, readResource } from './resources/index.js';

export { queryRows } from './tools/gaql-query.js';
export { redactSecrets };

const { version: SERVER_VERSION } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);
const SERVER_NAME = 'google-ads-mcp';
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 12;

/**
 * Verify Node.js runtime meets google-ads-api 26.x minimum requirement (>=22.12.0).
 * @param {string} [versionString=process.versions.node]
 * @returns {{ supported: boolean, current: string, required: string }}
 */
export function checkNodeVersion(versionString = process.versions.node) {
  const [majorStr = '0', minorStr = '0'] = String(versionString).replace(/^v/, '').split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const supported = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    supported,
    current: String(versionString).replace(/^v/, ''),
    required: `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`,
  };
}

/**
 * Redirect stdout console methods to stderr so library logging
 * (e.g. google-ads-api's console.log in listAccessibleCustomers)
 * can never corrupt the stdio MCP JSON-RPC stream.
 * @param {Console} [targetConsole=console]
 */
export function installStdioLoggingGuard(targetConsole = console) {
  const toStderr = (...args) => {
    const formatted = formatWithOptions({ depth: 4, breakLength: Infinity }, ...args);
    targetConsole.error(redactSecrets(formatted));
  };
  targetConsole.log = toStderr;
  targetConsole.info = toStderr;
  targetConsole.debug = toStderr;
}

const toolsByName = {
  list_accounts: listAccounts,
  query: runGaqlQuery,
  describe_resource: describeResource,
  propose_changes: proposeChanges,
  apply_changes: applyChanges,
};

/**
 * Dispatch a tool call and always return an MCP CallToolResult (with isError: true on failure).
 * @param {string} name
 * @param {Object} params
 * @param {{ readOnly?: boolean, handlers?: Object }} [options]
 * @returns {Promise<Object>}
 */
export async function handleToolCall(name, params = {}, options = {}) {
  const { readOnly = readOnlyEnabled(), handlers = {} } = options;
  try {
    if (!Object.hasOwn(toolsByName, name)) return formatError(new Error(`Unknown tool: ${name}`));
    if (name === 'apply_changes' && readOnly) {
      return formatError(new Error('apply_changes is disabled in read-only mode (GOOGLE_ADS_READ_ONLY=true)'));
    }
    const handle = handlers[name] ?? toolsByName[name];
    return await handle(params);
  } catch (error) {
    console.error(`Tool error (${name}):`, redactSecrets(error?.message || String(error)));
    return formatError(error);
  }
}

/**
 * Create and configure an MCP Server instance.
 * @param {{ readOnly?: boolean, handlers?: Object }} [options]
 * @returns {Server}
 */
export function createServer({ readOnly = readOnlyEnabled(), handlers = {} } = {}) {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  const tools = getTools({ readOnly });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: params } = request.params;
    return handleToolCall(name, params, { readOnly, handlers });
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: getResourcesList() }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    try {
      return readResource(uri);
    } catch (error) {
      console.error(`Resource error (${uri}):`, redactSecrets(error?.message || String(error)));
      throw error;
    }
  });

  return server;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

async function main() {
  installStdioLoggingGuard();

  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.supported) {
    console.error(
      `${SERVER_NAME} requires Node.js >=${nodeCheck.required} (detected v${nodeCheck.current}). ` +
      `Upgrade Node.js to 22.12+ LTS (required by google-ads-api 26.x).`
    );
    process.exit(1);
  }

  const { valid, missing } = validateEnvironment();
  if (!valid) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  const readOnly = readOnlyEnabled();
  if (readOnly) {
    console.error('Read-only mode enabled — apply_changes tool disabled (propose_changes remains available)');
  }

  const server = createServer({ readOnly });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`${SERVER_NAME} v${SERVER_VERSION} started`);
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('Fatal error:', redactSecrets(error?.message || String(error)));
    process.exit(1);
  });
}
