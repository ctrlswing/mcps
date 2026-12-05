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
 * Apply GAQL LIMIT safely before any PARAMETERS clause, honor inline LIMIT,
 * enforce MAX_QUERY_LIMIT, and fetch one extra row (within cap) for exact truncation detection.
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

  let finalQuery;
  if (limitMatch) {
    finalQuery =
      cleaned.slice(0, limitMatch.index) +
      `LIMIT ${fetchLimit}` +
      cleaned.slice(limitMatch.index + limitMatch.length);
  } else if (parametersIndex !== -1) {
    const before = cleaned.slice(0, parametersIndex).trimEnd();
    const paramsClause = cleaned.slice(parametersIndex);
    finalQuery = `${before} LIMIT ${fetchLimit} ${paramsClause}`;
  } else {
    finalQuery = `${cleaned} LIMIT ${fetchLimit}`;
  }

  return { finalQuery, effectiveLimit, fetchLimit };
}

/**
 * Flatten a nested result row into a flat object without mutating or duplicating values.
 * Converts nested structures like { campaign: { id: '123' } } to { 'campaign.id': '123' }.
 * Preserves Google Ads API raw values (no micros conversion).
 *
 * @param {Object} row - Query result row
 * @param {string} [prefix=''] - Key prefix for nested objects
 * @returns {Object} Flattened row
 */
export function flattenRow(row, prefix = '') {
  const result = {};

  for (const [key, value] of Object.entries(row)) {
    const newKey = prefix ? `${prefix}.${key}` : key;

    if (value === null || value === undefined) {
      result[newKey] = null;
    } else if (typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenRow(value, newKey));
    } else {
      result[newKey] = value;
    }
  }

  return result;
}

/**
 * Fit flattened rows strictly within a serialized response byte budget on row boundaries.
 * Enforces the budget on row 0 as well so a single oversized row never silently exceeds
 * maxBytes or reports query_truncated=false.
 *
 * @param {Array<Object>} flattenedRows
 * @param {number} maxBytes
 * @param {number} envelopeOverheadBytes
 * @returns {{ rows: Array<Object>, truncatedByBytes: boolean, firstRowBytes: number | null }}
 */
function capRowsToByteBudget(flattenedRows, maxBytes, envelopeOverheadBytes) {
  const rows = [];
  let usedBytes = envelopeOverheadBytes;
  let truncatedByBytes = false;
  let firstRowBytes = null;

  for (let i = 0; i < flattenedRows.length; i++) {
    const rawRowBytes = Buffer.byteLength(JSON.stringify(flattenedRows[i]), 'utf8');
    if (i === 0) {
      firstRowBytes = rawRowBytes;
    }
    const rowBytes = rawRowBytes + (rows.length > 0 ? 1 : 0);
    if (usedBytes + rowBytes > maxBytes) {
      truncatedByBytes = true;
      break;
    }
    rows.push(flattenedRows[i]);
    usedBytes += rowBytes;
  }

  return { rows, truncatedByBytes, firstRowBytes };
}

/**
 * Execute raw GAQL SELECT queries.
 *
 * @param {Object} params
 * @param {string} [params.customer_id] - Google Ads account ID
 * @param {string} [params.login_customer_id] - Optional MCC login customer ID
 * @param {string} params.query - GAQL query string (SELECT only)
 * @param {number} [params.limit=100] - Maximum rows to return (max: 10000)
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} MCP response with query results
 */
export async function runGaqlQuery(params = {}, _deps = {}) {
  try {
    if (!params.query || typeof params.query !== 'string') {
      throw new Error('query parameter is required and must be a string');
    }

    const query = params.query.trim();
    if (!query) {
      throw new Error('query cannot be empty');
    }

    if (!/^SELECT\b/i.test(query)) {
      throw new Error(
        'Query must start with SELECT. This tool only supports read operations.'
      );
    }

    const customerId = getCustomerId(params);
    const maxResponseBytes = getMaxQueryBytes(_deps.maxResponseBytes);
    const { finalQuery, effectiveLimit, fetchLimit } = prepareGaqlQuery(
      query,
      params.limit,
      MAX_QUERY_LIMIT
    );

    const startTime = Date.now();
    const { result: rawResults, resolution } = await withResolvedCustomer(
      {
        customerId,
        explicitLoginCustomerId: params.login_customer_id,
        credentials: _deps.credentials,
      },
      (customer) => customer.query(finalQuery),
      _deps
    );
    const executionTime = Date.now() - startTime;

    const probeEnabled = fetchLimit > effectiveLimit;
    const truncatedByRowLimit = probeEnabled
      ? rawResults.length > effectiveLimit
      : rawResults.length >= effectiveLimit;

    const trimmedResults = rawResults.length > effectiveLimit
      ? rawResults.slice(0, effectiveLimit)
      : rawResults;

    const rowsFetched = trimmedResults.length;
    const flattenedRows = trimmedResults.map(row => flattenRow(row));
    const fields = flattenedRows.length > 0 ? Object.keys(flattenedRows[0]) : [];

    const queryPreview = finalQuery.length > 200
      ? finalQuery.substring(0, 200) + '...'
      : finalQuery;

    // Measure worst-case JSON envelope overhead (with fields + metadata + truncation warning)
    const sampleEnvelope = formatSuccess({
      summary: `Query fetched ${rowsFetched} rows, but row 1 (999999999 bytes) exceeded the ${maxResponseBytes} byte cap (0 rows returned) in ${executionTime}ms`,
      data: { rows: [], fields },
      metadata: {
        customer_id: customerId,
        login_customer_id: resolution.loginCustomerId,
        login_customer_source: resolution.source,
        row_count: rowsFetched,
        rows_fetched: rowsFetched,
        field_count: fields.length,
        execution_time_ms: executionTime,
        limit_applied: effectiveLimit,
        query_truncated: true,
        truncation_reason: 'byte_limit',
        first_row_bytes: 999999999,
        response_bytes: maxResponseBytes,
        max_response_bytes: maxResponseBytes,
        query_preview: queryPreview,
        warnings: [
          `Row 1 alone is 999999999 bytes, exceeding the ${maxResponseBytes}-byte response cap (0 of ${rowsFetched} fetched rows returned). Narrow SELECT fields (omit large text/JSON columns) or raise GOOGLE_ADS_MCP_MAX_QUERY_BYTES.`
        ],
      },
    });
    const envelopeOverheadBytes = Buffer.byteLength(sampleEnvelope.content[0].text, 'utf8');

    const { rows: data, truncatedByBytes, firstRowBytes } = capRowsToByteBudget(
      flattenedRows,
      maxResponseBytes,
      envelopeOverheadBytes
    );

    const rowCount = data.length;
    const zeroRowsFit = truncatedByBytes && rowCount === 0 && rowsFetched > 0;
    const queryTruncated = truncatedByRowLimit || truncatedByBytes;
    const truncationReason = truncatedByBytes
      ? 'byte_limit'
      : (truncatedByRowLimit ? 'row_limit' : null);

    const warnings = [];
    if (zeroRowsFit) {
      warnings.push(
        `Row 1 alone is ${firstRowBytes} bytes, exceeding the ${maxResponseBytes}-byte response cap ` +
        `(0 of ${rowsFetched} fetched rows returned). Narrow SELECT fields (omit large text/JSON columns) ` +
        `or raise GOOGLE_ADS_MCP_MAX_QUERY_BYTES.`
      );
    } else if (truncatedByBytes) {
      warnings.push(
        `Response truncated at ${maxResponseBytes} byte cap (returning ${rowCount} of ${rowsFetched} fetched rows). Narrow SELECT fields, add WHERE filters, or reduce LIMIT.`
      );
    }

    const summary = zeroRowsFit
      ? `Query fetched ${rowsFetched} row${rowsFetched !== 1 ? 's' : ''}, but row 1 (${firstRowBytes} bytes) exceeded the ${maxResponseBytes}-byte response cap (0 rows returned) in ${executionTime}ms`
      : truncatedByBytes
        ? `Query returned ${rowCount} of ${rowsFetched} fetched rows (truncated at ${maxResponseBytes} byte cap) in ${executionTime}ms`
        : `Query returned ${rowCount} row${rowCount !== 1 ? 's' : ''} in ${executionTime}ms`;

    const buildResponse = (responseBytes) => formatSuccess({
      summary,
      data: {
        rows: data,
        fields
      },
      metadata: {
        customer_id: customerId,
        login_customer_id: resolution.loginCustomerId,
        login_customer_source: resolution.source,
        row_count: rowCount,
        rows_fetched: rowsFetched,
        field_count: fields.length,
        execution_time_ms: executionTime,
        limit_applied: effectiveLimit,
        query_truncated: queryTruncated,
        truncation_reason: truncationReason,
        ...(zeroRowsFit ? { first_row_bytes: firstRowBytes } : {}),
        response_bytes: responseBytes,
        max_response_bytes: maxResponseBytes,
        query_preview: queryPreview,
        warnings,
      }
    });

    // Compute exact UTF-8 response_bytes in two quick passes (handles digit-width boundary)
    let response = buildResponse(0);
    let measured = Buffer.byteLength(response.content[0].text, 'utf8');
    response = buildResponse(measured);
    const finalMeasured = Buffer.byteLength(response.content[0].text, 'utf8');
    if (finalMeasured !== measured) {
      response = buildResponse(finalMeasured);
    }

    return response;
  } catch (error) {
    return formatError(error);
  }
}
