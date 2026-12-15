/**
 * Response formatting and credential redaction utilities for MCP tools.
 */

const SECRET_ENV_VARS = [
  'GOOGLE_ADS_CLIENT_ID',
  'GOOGLE_ADS_CLIENT_SECRET',
  'GOOGLE_ADS_REFRESH_TOKEN',
  'GOOGLE_ADS_DEVELOPER_TOKEN',
  'GOOGLE_ADS_MCP_TOKEN_KEY',
];

/**
 * Redact known credentials and token patterns from a string.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return text;
  }

  let redacted = text;

  // 1. Exact matches against configured secret env vars (longest first to avoid partial overlap)
  const envValues = SECRET_ENV_VARS
    .map(name => process.env[name])
    .filter(val => typeof val === 'string' && val.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of envValues) {
    if (redacted.includes(secret)) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
  }

  // 2. Common OAuth / header / query-param credential patterns
  redacted = redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/\bGOCSPX-[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(
      /(["']?(?:refresh_token|access_token|client_secret|developer[-_]token|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;}\]]+)/gi,
      '$1[REDACTED]'
    );

  return redacted;
}

/**
 * Recursively redact string values inside plain objects/arrays.
 * @param {any} value
 * @returns {any}
 */
function redactDeep(value) {
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactDeep);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * Extract structured error items from Google Ads API errors.
 * @param {any} error
 * @returns {Array<Object>}
 */
export function extractGoogleAdsErrorDetails(error) {
  if (!error || typeof error !== 'object') {
    return [];
  }

  const rawItems = [];

  if (Array.isArray(error.errors)) {
    rawItems.push(...error.errors);
  } else if (Array.isArray(error.failures)) {
    for (const f of error.failures) {
      if (Array.isArray(f?.errors)) {
        rawItems.push(...f.errors);
      } else {
        rawItems.push(f);
      }
    }
  } else if (Array.isArray(error.cause?.details)) {
    for (const detail of error.cause.details) {
      if (Array.isArray(detail?.errors)) {
        rawItems.push(...detail.errors);
      }
    }
  }

  return rawItems.map(item => {
    if (typeof item === 'string') {
      return { message: redactSecrets(item) };
    }

    const fieldPathElements = item?.location?.field_path_elements;
    const computedFieldPath = Array.isArray(fieldPathElements) && fieldPathElements.length > 0
      ? fieldPathElements.map(e => (e.index !== undefined && e.index !== null ? `${e.field_name}[${e.index}]` : e.field_name)).join('.')
      : undefined;
    const fieldPath = computedFieldPath
      || (typeof item?.field_path === 'string' && item.field_path ? item.field_path : undefined);
    const computedOpIndex = fieldPathElements?.[0]?.index;
    const operationIndex = (computedOpIndex !== undefined && computedOpIndex !== null)
      ? computedOpIndex
      : (typeof item?.operation_index === 'number' && item.operation_index >= 0 ? item.operation_index : undefined);

    const trigger = item?.trigger?.string_value
      ?? item?.trigger?.int64_value
      ?? item?.trigger?.double_value
      ?? item?.trigger?.boolean_value
      ?? (typeof item?.trigger === 'string' || typeof item?.trigger === 'number' || typeof item?.trigger === 'boolean'
        ? item.trigger
        : undefined);

    const entry = {
      message: redactSecrets(item?.message || item?.error_message || JSON.stringify(item?.error_code || item)),
    };

    if (item?.error_code !== undefined) {
      entry.error_code = redactDeep(item.error_code);
    } else if (item?.code !== undefined) {
      entry.error_code = redactDeep(item.code);
    }
    if (operationIndex !== undefined && operationIndex !== null) {
      entry.operation_index = operationIndex;
    }
    if (fieldPath) {
      entry.field_path = redactSecrets(fieldPath);
    }
    if (trigger !== undefined && trigger !== null) {
      entry.trigger = typeof trigger === 'string' ? redactSecrets(trigger) : trigger;
    }

    return entry;
  });
}

/**
 * Format successful tool response as compact JSON.
 * @param {Object} options
 * @param {string} options.summary - Human-readable summary
 * @param {any} options.data - Result data
 * @param {Object} [options.metadata] - Additional metadata
 * @param {Object} [options.structuredContent] - Optional MCP structuredContent payload
 * @returns {Object} MCP-formatted response
 */
export function formatSuccess({ summary, data, metadata = {}, structuredContent }) {
  const response = {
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

  if (structuredContent !== undefined) {
    response.structuredContent = structuredContent;
  }

  return response;
}

/**
 * Format an error as an MCP tool result (`isError: true`) preserving Google's
 * real error details with credentials redacted.
 * @param {any} error - Original error
 * @param {Object} [result] - Optional per-operation results from a failed apply
 * @returns {Object} MCP tool error response
 */
export function formatError(error, { data, metadata } = {}) {
  const details = extractGoogleAdsErrorDetails(error);

  let message = '';
  if (typeof error === 'string') {
    message = error;
  } else if (typeof error?.message === 'string' && error.message) {
    message = error.message;
  } else if (details.length > 0) {
    message = details.map(d => d.message).filter(Boolean).join('; ');
  } else if (typeof error?.details === 'string' && error.details) {
    message = error.details;
  } else if (typeof error?.toString === 'function') {
    const str = error.toString();
    if (str && str !== '[object Object]') {
      message = str;
    }
  }

  if (!message || message === '{}' || message === '[object Object]') {
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== '{}') {
        message = serialized;
      }
    } catch {
      // Ignore circular serialization failures
    }
  }

  if (!message) {
    message = `Unknown error (${error?.constructor?.name || typeof error})`;
  }

  // If error.details is a distinct string from message (e.g. gRPC details), preserve it
  const grpcDetails = typeof error?.details === 'string' && error.details && error.details !== message
    ? redactSecrets(error.details)
    : undefined;

  const requestId = error?.request_id || error?.cause?.request_id;
  const code = error?.code ?? error?.cause?.code;
  const status = error?.cause?.status ?? error?.response?.status;

  const errorPayload = {
    message: redactSecrets(message),
    ...(grpcDetails ? { detail: grpcDetails } : {}),
    ...(code !== undefined && code !== null ? { code: typeof code === 'string' ? redactSecrets(code) : code } : {}),
    ...(status !== undefined && status !== null ? { status } : {}),
    ...(requestId ? { request_id: redactSecrets(String(requestId)) } : {}),
    ...(details.length > 0 ? { details } : {}),
  };

  return {
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({
        success: false,
        error: errorPayload,
        data,
        metadata,
      })
    }]
  };
}
