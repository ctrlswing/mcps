import { withResolvedCustomer } from '../auth.js';
import { formatSuccess, formatError } from '../utils/response-format.js';
import { getCustomerId } from '../utils/validation.js';

export const DEFAULT_QUERY_LIMIT = 100;
export const MAX_QUERY_LIMIT = 10000;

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

    // Check word boundary before index i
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
    const { finalQuery, effectiveLimit, fetchLimit } = prepareGaqlQuery(
      query,
      params.limit,
      MAX_QUERY_LIMIT
    );

    const routingDeps = { ..._deps };
    // Preserve unit tests that pass a simple getCustomerClient mock without routing discovery
    if (_deps.getCustomerClient && !_deps.resolveRouting && !_deps.listAccessibleCustomers) {
      routingDeps.resolveRouting = async ({ explicitLoginCustomerId }) => ({
        loginCustomerId: explicitLoginCustomerId || null,
        source: explicitLoginCustomerId ? 'explicit' : 'direct',
        fromCache: false,
      });
    }

    const startTime = Date.now();
    const { result: rawResults, resolution } = await withResolvedCustomer(
      {
        customerId,
        explicitLoginCustomerId: params.login_customer_id,
      },
      (customer) => customer.query(finalQuery),
      routingDeps
    );
    const executionTime = Date.now() - startTime;

    const probeEnabled = fetchLimit > effectiveLimit;
    const queryTruncated = probeEnabled
      ? rawResults.length > effectiveLimit
      : rawResults.length >= effectiveLimit;

    const trimmedResults = rawResults.length > effectiveLimit
      ? rawResults.slice(0, effectiveLimit)
      : rawResults;

    const data = trimmedResults.map(row => flattenRow(row));
    const rowCount = data.length;
    const fields = data.length > 0 ? Object.keys(data[0]) : [];

    return formatSuccess({
      summary: `Query returned ${rowCount} row${rowCount !== 1 ? 's' : ''} in ${executionTime}ms`,
      data: {
        rows: data,
        fields
      },
      metadata: {
        customer_id: customerId,
        login_customer_id: resolution.loginCustomerId,
        login_customer_source: resolution.source,
        row_count: rowCount,
        field_count: fields.length,
        execution_time_ms: executionTime,
        limit_applied: effectiveLimit,
        query_truncated: queryTruncated,
        query_preview: finalQuery.length > 200
          ? finalQuery.substring(0, 200) + '...'
          : finalQuery
      }
    });
  } catch (error) {
    return formatError(error);
  }
}
