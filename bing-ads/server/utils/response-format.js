import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

export function redactSecrets(text) {
  let message = String(text || 'Unknown error');
  for (const key of ['BING_ADS_REFRESH_TOKEN', 'BING_ADS_CLIENT_SECRET', 'BING_ADS_DEVELOPER_TOKEN', 'BWS_ACCESS_TOKEN']) {
    if (process.env[key]) message = message.replaceAll(process.env[key], '[REDACTED]');
  }
  return message
    .replace(/\bBearer\s+[^\s,"']+/gi, 'Bearer [REDACTED]')
    .replace(/((?:refresh_token|access_token|client_secret|DeveloperToken|AuthenticationToken)["']?\s*[:=]\s*["']?)[^\s,"'&}]+/gi, '$1[REDACTED]');
}

export function formatSuccess({ summary, data, metadata = {} }) {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        success: true,
        summary,
        data,
        metadata: {
          rowCount: Array.isArray(data) ? data.length : undefined,
          warnings: [],
          ...metadata
        }
      })
    }]
  };
}

export function formatError(error) {
  const message = redactSecrets(error?.message || String(error));

  if (
    message.includes('required')
    || message.includes('Invalid')
    || message.includes('Unauthorized')
    || message.includes('access_token')
  ) {
    throw new McpError(ErrorCode.InvalidParams, message);
  }

  throw new McpError(ErrorCode.InternalError, message);
}
