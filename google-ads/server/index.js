#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

// Import auth for validation
import { validateEnvironment } from './auth.js';

// Import tools
import { getTools } from './tools/definitions.js';
import { listAccounts } from './tools/list-accounts.js';
import { runGaqlQuery } from './tools/gaql-query.js';
import { mutate } from './tools/mutate.js';

// Import resources
import { getResourcesList, readResource } from './resources/index.js';

// Import prompts
import { getPromptsList, renderPrompt } from './prompts/templates.js';

// Server metadata
const { version: SERVER_VERSION } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);
const SERVER_NAME = 'google-ads-mcp';

/**
 * Redirect stdout console methods to stderr so library logging
 * (e.g. google-ads-api's console.log in listAccessibleCustomers)
 * can never corrupt the stdio MCP JSON-RPC stream.
 * @param {Console} [targetConsole=console]
 */
export function installStdioLoggingGuard(targetConsole = console) {
  const toStderr = (...args) => targetConsole.error(...args);
  targetConsole.log = toStderr;
  targetConsole.info = toStderr;
  targetConsole.debug = toStderr;
}

/**
 * Create and configure an MCP Server instance.
 * @param {{ readOnly?: boolean }} [options]
 * @returns {Server}
 */
export function createServer({ readOnly = process.env.GOOGLE_ADS_READ_ONLY === 'true' } = {}) {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
    }
  );

  const tools = getTools({ readOnly });

  // Register list_tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools };
  });

  // Register call_tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: params } = request.params;

    try {
      switch (name) {
        case 'list_accounts':
          return await listAccounts(params);

        case 'query':
          return await runGaqlQuery(params);

        case 'mutate':
          if (readOnly) throw new Error('Mutate is disabled in read-only mode (GOOGLE_ADS_READ_ONLY=true)');
          return await mutate(params);

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error) {
      console.error(`Tool error (${name}):`, error);
      throw error;
    }
  });

  // Register list_prompts handler
  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return { prompts: getPromptsList() };
  });

  // Register get_prompt handler
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      return renderPrompt(name, args || {});
    } catch (error) {
      console.error(`Prompt error (${name}):`, error);
      throw error;
    }
  });

  // Register list_resources handler
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: getResourcesList() };
  });

  // Register read_resource handler
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    try {
      return readResource(uri);
    } catch (error) {
      console.error(`Resource error (${uri}):`, error);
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

// Start server when executed directly
async function main() {
  installStdioLoggingGuard();

  const { valid, missing } = validateEnvironment();
  if (!valid) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  const readOnly = process.env.GOOGLE_ADS_READ_ONLY === 'true';
  if (readOnly) {
    console.error('Read-only mode enabled — mutate tool disabled');
  }

  const server = createServer({ readOnly });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`${SERVER_NAME} v${SERVER_VERSION} started`);
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}
