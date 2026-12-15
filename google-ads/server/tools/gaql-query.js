import { enums, fields as gaFields, services } from 'google-ads-api';
import { withResolvedCustomer } from '../auth.js';
import { formatSuccess, formatError } from '../utils/response-format.js';
import { getCustomerId } from '../utils/validation.js';

export const DEFAULT_QUERY_LIMIT = 100;
export const MAX_QUERY_LIMIT = 10000;
export const DEFAULT_MAX_QUERY_BYTES = 64 * 1024; // 64 KB (~16k-18k tokens)

/**
 * Resolve maximum response byte cap from override, env var, or default (64 KB).
 * @param {number} [overrideBytes]
 * @returns {number}
 */
export function getMaxQueryBytes(overrideBytes) {
  if (overrideBytes !== undefined && overrideBytes !== null) {
    const n = Number(overrideBytes);
    if (!Number.isInteger(n) || n < 1024) {
      throw new Error(`Invalid maxResponseBytes: must be an integer >= 1024, got "${overrideBytes}"`);
    }
    return n;
  }

  const envVal = process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES;
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (!Number.isInteger(n) || n < 1024) {
      throw new Error(
        `Invalid GOOGLE_ADS_MCP_MAX_QUERY_BYTES: must be an integer >= 1024, got "${envVal}"`
      );
    }
    return n;
  }

  return DEFAULT_MAX_QUERY_BYTES;
}

/**
 * Find top-level keyword clauses outside single/double-quoted string literals.
 * @param {string} query
 * @returns {{ limitMatch: { index: number, length: number, value: number } | null, parametersIndex: number }}
 */
function findQueryClauses(query) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let limitMatch = null;
  let parametersIndex = -1;

  for (let i = 0; i < query.length; i++) {
    const ch = query[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (ch === '\\' && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (inSingle || inDouble) {
      continue;
    }

    const prevIsWord = i > 0 && /[A-Za-z0-9_]/.test(query[i - 1]);
    if (prevIsWord) {
      continue;
    }

    const slice = query.slice(i);

    if (parametersIndex === -1) {
      const paramRe = /^PARAMETERS\b/i;
      if (paramRe.test(slice)) {
        parametersIndex = i;
        break; // PARAMETERS is always the final clause in GAQL
      }
    }

    const limitRe = /^LIMIT\s+(\d+)\b/i;
    const match = slice.match(limitRe);
    if (match) {
      limitMatch = {
        index: i,
        length: match[0].length,
        value: parseInt(match[1], 10),
      };
    }
  }

  return { limitMatch, parametersIndex };
}

/**
 * Ensure the GAQL query includes PARAMETERS omit_unselected_resource_names=true
 * unless the caller already explicitly set omit_unselected_resource_names.
 * @param {string} queryWithLimit
 * @returns {string}
 */
function ensureOmitUnselectedResourceNames(queryWithLimit) {
  const { parametersIndex } = findQueryClauses(queryWithLimit);
  if (parametersIndex === -1) {
    return `${queryWithLimit} PARAMETERS omit_unselected_resource_names=true`;
  }

  const paramsClause = queryWithLimit.slice(parametersIndex);
  if (/\bomit_unselected_resource_names\b/i.test(paramsClause)) {
    return queryWithLimit;
  }

  const trimmed = queryWithLimit.trimEnd();
  const separator = trimmed.endsWith(',') ? ' ' : ', ';
  return `${trimmed}${separator}omit_unselected_resource_names=true`;
}

/**
 * Apply GAQL LIMIT safely before any PARAMETERS clause, honor inline LIMIT,
 * enforce MAX_QUERY_LIMIT, fetch one extra row (within cap) for exact truncation detection,
 * and append PARAMETERS omit_unselected_resource_names=true unless already specified.
 *
 * @param {string} rawQuery - Trimmed GAQL query
 * @param {number} [requestedLimit=100] - Caller-specified row limit
 * @param {number} [maxLimit=10000] - Hard ceiling on returned/fetched rows
 * @returns {{ finalQuery: string, effectiveLimit: number, fetchLimit: number }}
 */
export function prepareGaqlQuery(rawQuery, requestedLimit = DEFAULT_QUERY_LIMIT, maxLimit = MAX_QUERY_LIMIT) {
  const cleaned = rawQuery.trim().replace(/;\s*$/, '').trim();
  const parsedRequested = requestedLimit === undefined || requestedLimit === null
    ? DEFAULT_QUERY_LIMIT
    : Number(requestedLimit);

  if (!Number.isInteger(parsedRequested) || parsedRequested < 1) {
    throw new Error(`Invalid limit: must be a positive integer (1 to ${maxLimit})`);
  }

  const { limitMatch, parametersIndex } = findQueryClauses(cleaned);

  let effectiveLimit;
  if (limitMatch) {
    if (limitMatch.value < 1) {
      throw new Error(`Invalid inline LIMIT: must be a positive integer (1 to ${maxLimit})`);
    }
    effectiveLimit = Math.min(limitMatch.value, maxLimit);
  } else {
    effectiveLimit = Math.min(parsedRequested, maxLimit);
  }

  const fetchLimit = Math.min(effectiveLimit + 1, maxLimit);

  let queryWithLimit;
  if (limitMatch) {
    queryWithLimit =
      cleaned.slice(0, limitMatch.index) +
      `LIMIT ${fetchLimit}` +
      cleaned.slice(limitMatch.index + limitMatch.length);
  } else if (parametersIndex !== -1) {
    const before = cleaned.slice(0, parametersIndex).trimEnd();
    const paramsClause = cleaned.slice(parametersIndex);
    queryWithLimit = `${before} LIMIT ${fetchLimit} ${paramsClause}`;
  } else {
    queryWithLimit = `${cleaned} LIMIT ${fetchLimit}`;
  }

  const finalQuery = ensureOmitUnselectedResourceNames(queryWithLimit);

  return { finalQuery, effectiveLimit, fetchLimit };
}

/**
 * Decode a numeric Google Ads enum value (or array of numeric enums) back into its
 * canonical Google Ads API string enum name using google-ads-api's field metadata.
 * Google's REST API returns string enum names on the wire; google-ads-api's REST parser
 * converts them to integers for gRPC compatibility.
 *
 * @param {string} fieldPath - Dotted GAQL field path (e.g. "campaign.status")
 * @param {*} value
 * @returns {*}
 */
export function decodeEnumFieldValue(fieldPath, value) {
  const enumName = gaFields?.enumFields?.[fieldPath];
  if (!enumName) return value;
  const enumTable = enums?.[enumName];
  if (!enumTable) return value;

  if (typeof value === 'number' && typeof enumTable[value] === 'string') {
    return enumTable[value];
  }
  if (Array.isArray(value)) {
    return value.map(item =>
      (typeof item === 'number' && typeof enumTable[item] === 'string') ? enumTable[item] : item
    );
  }
  return value;
}

/**
 * Overlay stringified enum names from a protobuf-decoded shadow object onto an original
 * nested value without dropping unknown fields or coercing non-enum types (e.g. string IDs).
 */
function mergeShadowEnums(orig, shadow) {
  if (orig === null || orig === undefined || shadow === null || shadow === undefined) {
    return orig;
  }
  if (typeof orig === 'number' && typeof shadow === 'string') {
    return shadow;
  }
  if (Array.isArray(orig) && Array.isArray(shadow)) {
    return orig.map((item, idx) => mergeShadowEnums(item, shadow[idx]));
  }
  if (typeof orig === 'object' && !Array.isArray(orig) && typeof shadow === 'object' && !Array.isArray(shadow)) {
    const out = {};
    for (const [k, v] of Object.entries(orig)) {
      out[k] = Object.prototype.hasOwnProperty.call(shadow, k) ? mergeShadowEnums(v, shadow[k]) : v;
    }
    return out;
  }
  return orig;
}

function getNestedValueByPath(obj, dottedPath) {
  let cursor = obj;
  for (const part of dottedPath.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/** Keep raw micros and IDs. Only construct a protobuf shadow for repeated messages. */
export function flattenRow(row, prefix = '') {
  const result = {};
  let shadows;
  function visit(record, parent) {
    for (const [key, value] of Object.entries(record)) {
      const field = parent ? `${parent}.${key}` : key;
      if (value == null) {
        result[field] = null;
      } else if (typeof value === 'object' && !Array.isArray(value)) {
        visit(value, field);
      } else if (Array.isArray(value) && value.some(item => item && typeof item === 'object' && !Array.isArray(item))) {
        const root = field.split('.')[0];
        shadows ??= new Map();
        if (!shadows.has(root)) {
          try {
            const msg = services.GoogleAdsRow.fromObject({ [root]: row[root] });
            shadows.set(root, services.GoogleAdsRow.toObject(msg, { enums: String }));
          } catch {
            shadows.set(root, null);
          }
        }
        result[field] = mergeShadowEnums(value, getNestedValueByPath(shadows.get(root), field));
      } else {
        result[field] = decodeEnumFieldValue(field, value);
      }
    }
  }
  visit(row, prefix);
  return result;
}

/** Execute a SELECT once. Batch consumers use the flat rows without the chat envelope. */
export async function queryRows(params = {}, deps = {}) {
  if (!params.query || typeof params.query !== 'string') {
    throw new Error('query parameter is required and must be a string');
  }
  const query = params.query.trim();
  if (!query) throw new Error('query cannot be empty');
  if (!/^SELECT\b/i.test(query)) {
    throw new Error('Query must start with SELECT. This tool only supports read operations.');
  }

  const customerId = getCustomerId(params);
  const { finalQuery, effectiveLimit, fetchLimit } = prepareGaqlQuery(query, params.limit);
  const start = Date.now();
  const { result, resolution } = await withResolvedCustomer(
    { customerId, explicitLoginCustomerId: params.login_customer_id, credentials: deps.credentials },
    customer => customer.query(finalQuery),
    deps
  );
  const executionTime = Date.now() - start;
  // At the hard API ceiling there is no room for a probe row.
  const truncated = fetchLimit > effectiveLimit ? result.length > effectiveLimit : result.length >= effectiveLimit;
  return {
    rows: result.slice(0, effectiveLimit).map(row => flattenRow(row)),
    truncated, customerId, resolution, effectiveLimit, executionTime,
    queryPreview: finalQuery.length > 200 ? finalQuery.slice(0, 200) + '...' : finalQuery,
  };
}

// The byte count includes its own decimal digits. Only the digit count can
// change on the next pass, including at boundaries such as 9999 -> 10000.
function measureEnvelope(summary, fields, metadata, rowBytes = 0) {
  const response = formatSuccess({ summary, data: { fields, rows: [] }, metadata: { ...metadata, response_bytes: 0 } });
  const base = Buffer.byteLength(response.content[0].text) - 1 + rowBytes; // Exclude the placeholder 0.
  let bytes = base;
  while (bytes !== base + String(bytes).length) bytes = base + String(bytes).length;
  return { ...metadata, response_bytes: bytes };
}

function formatQueryResult(result, maxBytes) {
  const { rows, truncated, customerId, resolution, effectiveLimit, executionTime, queryPreview } = result;
  const keys = new Set();
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key);
  const fields = [...keys];
  const common = {
    customer_id: customerId,
    login_customer_id: resolution.loginCustomerId,
    login_customer_source: resolution.source,
    rows_fetched: rows.length,
    field_count: fields.length,
    execution_time_ms: executionTime,
    limit_applied: effectiveLimit,
    max_response_bytes: maxBytes,
  };

  // Bound the table itself first. Don't build or serialize the rest of a wide result.
  const table = [];
  const sizes = [];
  let used = 0;
  let firstRowBytes;
  for (const record of rows) {
    const row = fields.map(key => Object.hasOwn(record, key) ? record[key] : null);
    const bytes = Buffer.byteLength(JSON.stringify(row));
    firstRowBytes ??= bytes;
    const size = bytes + (table.length ? 1 : 0);
    if (used + size > maxBytes) break;
    table.push(row);
    sizes.push(size);
    used += size;
  }

  // Fit whole rows against the actual envelope, including any truncation warning.
  for (;;) {
    const count = table.length;
    const capped = count < rows.length;
    const noRoom = capped && !count;
    const summary = capped
      ? `Query returned ${count} of ${rows.length} fetched rows (truncated at ${maxBytes} byte cap) in ${executionTime}ms`
      : `Query returned ${count} row${count === 1 ? '' : 's'} in ${executionTime}ms`;
    const warning = noRoom
      ? `Row 1 (${firstRowBytes} bytes) and the response metadata exceed the ${maxBytes} byte cap. Narrow SELECT fields or raise GOOGLE_ADS_MCP_MAX_QUERY_BYTES.`
      : `Response truncated at ${maxBytes} byte cap (returning ${count} of ${rows.length} fetched rows). Narrow SELECT fields, add WHERE filters, or reduce LIMIT.`;
    const metadata = measureEnvelope(summary, fields, {
      ...common,
      row_count: count,
      query_preview: queryPreview,
      query_truncated: truncated || capped,
      truncation_reason: capped ? 'byte_limit' : (truncated ? 'row_limit' : null),
      ...(noRoom ? { first_row_bytes: firstRowBytes } : {}),
      warnings: capped ? [warning] : [],
    }, used);
    if (metadata.response_bytes <= maxBytes) {
      return formatSuccess({ summary, data: { fields, rows: table }, metadata });
    }
    if (!count) {
      // Even the empty table does not fit. Omit the field names and query preview.
      const summary = `The response envelope (${metadata.response_bytes} bytes) exceeded the ${maxBytes} byte cap.`;
      const compact = measureEnvelope(summary, [], {
        ...common, row_count: 0, fields_omitted: true, envelope_bytes: metadata.response_bytes,
        query_truncated: true, truncation_reason: 'byte_limit',
        warnings: ['Select fewer fields or raise GOOGLE_ADS_MCP_MAX_QUERY_BYTES.'],
      });
      return formatSuccess({ summary, data: { fields: [], rows: [] }, metadata: compact });
    }
    const available = maxBytes - (metadata.response_bytes - used);
    while (table.length && used > available) {
      used -= sizes.pop();
      table.pop();
    }
  }
}

export async function runGaqlQuery(params = {}, deps = {}) {
  try {
    const maxBytes = getMaxQueryBytes(deps.maxResponseBytes);
    return formatQueryResult(await queryRows(params, deps), maxBytes);
  } catch (error) {
    return formatError(error);
  }
}
