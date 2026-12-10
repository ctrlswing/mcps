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

/**
 * Flatten a nested result row into a flat object without mutating or duplicating values.
 * Converts nested structures like { campaign: { id: '123' } } to { 'campaign.id': '123' }.
 * Preserves Google Ads API raw numeric/micros values while restoring enum names (strings)
 * from numeric enum codes produced by google-ads-api's parser.
 *
 * @param {Object} row - Query result row
 * @param {string} [prefix=''] - Key prefix for nested objects
 * @param {{ rootRow?: Object, shadowCache?: Map<string, Object|null> }} [_ctx] - Internal recursion context
 * @returns {Object} Flattened row
 */
export function flattenRow(row, prefix = '', _ctx = null) {
  const ctx = _ctx || { rootRow: row, shadowCache: new Map() };
  const result = {};

  for (const [key, value] of Object.entries(row)) {
    const newKey = prefix ? `${prefix}.${key}` : key;

    if (value === null || value === undefined) {
      result[newKey] = null;
    } else if (typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenRow(value, newKey, ctx));
    } else if (Array.isArray(value)) {
      if (value.some(item => item && typeof item === 'object' && !Array.isArray(item))) {
        const rootKey = newKey.split('.')[0];
        if (!ctx.shadowCache.has(rootKey)) {
          try {
            const msg = services.GoogleAdsRow.fromObject({ [rootKey]: ctx.rootRow[rootKey] });
            const obj = services.GoogleAdsRow.toObject(msg, { enums: String });
            ctx.shadowCache.set(rootKey, obj);
          } catch {
            ctx.shadowCache.set(rootKey, null);
          }
        }
        const shadowRoot = ctx.shadowCache.get(rootKey);
        const shadowVal = shadowRoot ? getNestedValueByPath(shadowRoot, newKey) : undefined;
        result[newKey] = shadowVal !== undefined ? mergeShadowEnums(value, shadowVal) : value;
      } else {
        result[newKey] = decodeEnumFieldValue(newKey, value);
      }
    } else {
      result[newKey] = decodeEnumFieldValue(newKey, value);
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
    const fieldSet = new Set();
    for (const row of flattenedRows) {
      for (const key of Object.keys(row)) {
        fieldSet.add(key);
      }
    }
    const fields = [...fieldSet];
    const tabularRows = flattenedRows.map(row =>
      fields.map(field => (Object.prototype.hasOwnProperty.call(row, field) ? row[field] : null))
    );

    const queryPreview = finalQuery.length > 200
      ? finalQuery.substring(0, 200) + '...'
      : finalQuery;

    const measureTwoPass = (builder) => {
      let resp = builder(0);
      let measured = Buffer.byteLength(resp.content[0].text, 'utf8');
      resp = builder(measured);
      const finalMeasured = Buffer.byteLength(resp.content[0].text, 'utf8');
      if (finalMeasured !== measured) {
        resp = builder(finalMeasured);
      }
      return {
        response: resp,
        bytes: Buffer.byteLength(resp.content[0].text, 'utf8'),
      };
    };

    const buildEnvelopeExceededResponse = (envelopeBytes) => {
      const compactSummary =
        `Query fetched ${rowsFetched} row${rowsFetched !== 1 ? 's' : ''}, ` +
        `but response envelope (${envelopeBytes} bytes for ${fields.length} field${fields.length !== 1 ? 's' : ''}) ` +
        `exceeded the ${maxResponseBytes}-byte cap (0 rows returned) in ${executionTime}ms`;
      const compactWarning =
        `Response envelope alone (${envelopeBytes} bytes for ${fields.length} field${fields.length !== 1 ? 's' : ''}) ` +
        `exceeded the ${maxResponseBytes}-byte cap (0 of ${rowsFetched} fetched rows returned). ` +
        `Select fewer fields or raise GOOGLE_ADS_MCP_MAX_QUERY_BYTES.`;

      const buildCompact = (responseBytes, includeWarning = true) => formatSuccess({
        summary: includeWarning
          ? compactSummary
          : `Envelope (${envelopeBytes}B) exceeded ${maxResponseBytes}B cap`,
        data: {
          fields: [],
          rows: [],
        },
        metadata: {
          customer_id: customerId,
          login_customer_id: resolution.loginCustomerId,
          login_customer_source: resolution.source,
          row_count: 0,
          rows_fetched: rowsFetched,
          field_count: fields.length,
          fields_omitted: true,
          execution_time_ms: executionTime,
          limit_applied: effectiveLimit,
          query_truncated: true,
          truncation_reason: 'byte_limit',
          envelope_bytes: envelopeBytes,
          response_bytes: responseBytes,
          max_response_bytes: maxResponseBytes,
          warnings: includeWarning ? [compactWarning] : [],
        },
      });

      const primary = measureTwoPass((b) => buildCompact(b, true));
      if (primary.bytes <= maxResponseBytes) {
        return primary.response;
      }
      return measureTwoPass((b) => buildCompact(b, false)).response;
    };

    // Measure realistic worst-case JSON envelope overhead for returning >=1 rows
    const sampleRowEnvelope = formatSuccess({
      summary: `Query returned ${rowsFetched} of ${rowsFetched} fetched rows (truncated at ${maxResponseBytes} byte cap) in ${executionTime}ms`,
      data: { fields, rows: [] },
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
        response_bytes: maxResponseBytes,
        max_response_bytes: maxResponseBytes,
        query_preview: queryPreview,
        warnings: [
          `Response truncated at ${maxResponseBytes} byte cap (returning ${rowsFetched} of ${rowsFetched} fetched rows). Narrow SELECT fields, add WHERE filters, or reduce LIMIT.`
        ],
      },
    });
    const rowEnvelopeOverheadBytes = Buffer.byteLength(sampleRowEnvelope.content[0].text, 'utf8');

    // Measure base empty envelope (without truncation warning) for accurate envelope diagnostics
    const emptyBaseEnvelope = formatSuccess({
      summary: `Query returned 0 rows in ${executionTime}ms`,
      data: { fields, rows: [] },
      metadata: {
        customer_id: customerId,
        login_customer_id: resolution.loginCustomerId,
        login_customer_source: resolution.source,
        row_count: 0,
        rows_fetched: rowsFetched,
        field_count: fields.length,
        execution_time_ms: executionTime,
        limit_applied: effectiveLimit,
        query_truncated: false,
        truncation_reason: null,
        response_bytes: maxResponseBytes,
        max_response_bytes: maxResponseBytes,
        query_preview: queryPreview,
        warnings: [],
      },
    });
    const emptyBaseEnvelopeBytes = Buffer.byteLength(emptyBaseEnvelope.content[0].text, 'utf8');

    // Fast path: if all fetched rows fit with no byte-truncation warning needed, return them directly.
    const allRowsBytes = tabularRows.reduce(
      (sum, row, idx) => sum + Buffer.byteLength(JSON.stringify(row), 'utf8') + (idx > 0 ? 1 : 0),
      0
    );
    if (emptyBaseEnvelopeBytes + allRowsBytes <= maxResponseBytes) {
      const untruncatedSummary = `Query returned ${rowsFetched} row${rowsFetched !== 1 ? 's' : ''} in ${executionTime}ms`;
      const untruncated = measureTwoPass((responseBytes) => formatSuccess({
        summary: untruncatedSummary,
        data: { fields, rows: tabularRows },
        metadata: {
          customer_id: customerId,
          login_customer_id: resolution.loginCustomerId,
          login_customer_source: resolution.source,
          row_count: rowsFetched,
          rows_fetched: rowsFetched,
          field_count: fields.length,
          execution_time_ms: executionTime,
          limit_applied: effectiveLimit,
          query_truncated: truncatedByRowLimit,
          truncation_reason: truncatedByRowLimit ? 'row_limit' : null,
          response_bytes: responseBytes,
          max_response_bytes: maxResponseBytes,
          query_preview: queryPreview,
          warnings: [],
        },
      }));
      if (untruncated.bytes <= maxResponseBytes) {
        return untruncated.response;
      }
    }

    if (emptyBaseEnvelopeBytes > maxResponseBytes || rowEnvelopeOverheadBytes > maxResponseBytes) {
      return buildEnvelopeExceededResponse(Math.max(emptyBaseEnvelopeBytes, rowEnvelopeOverheadBytes));
    }

    const { rows: data, truncatedByBytes, firstRowBytes } = capRowsToByteBudget(
      tabularRows,
      maxResponseBytes,
      rowEnvelopeOverheadBytes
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
        fields,
        rows: data,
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

    const measured = measureTwoPass(buildResponse);
    if (measured.bytes > maxResponseBytes) {
      // Even with 0 rows (or the zero-row diagnostic warning), the full envelope exceeded maxResponseBytes
      return buildEnvelopeExceededResponse(Math.max(emptyBaseEnvelopeBytes, measured.bytes));
    }

    return measured.response;
  } catch (error) {
    return formatError(error);
  }
}
