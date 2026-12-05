/**
 * describe_resource tool
 * Queries GoogleAdsFieldService directly (no account routing) to return field metadata,
 * enum values, query capabilities, and compatible metrics/segments for a resource.
 *
 * Adaptive output sizing:
 *   - Filtered calls, small resources (<= 40 fields), or detail='full' return full field metadata
 *     (types, enum_values, selectable/filterable/sortable/repeated) plus compatible metrics/segments.
 *   - Unfiltered large resources (> 40 fields) default to compact summary mode (field_names +
 *     metric/segment counts) so outputs stay below MCP client truncation limits; follow-up filtered
 *     calls are served from the in-process cache with 0 API calls.
 */

import { enums } from 'google-ads-api';
import { searchGoogleAdsFields } from '../utils/field-service.js';
import { formatSuccess, formatError } from '../utils/response-format.js';

export const RESOURCE_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
export const DESCRIBE_SUMMARY_FIELD_THRESHOLD = 40;

const VALID_DETAIL_MODES = new Set(['auto', 'summary', 'full']);

// Process-wide metadata cache: field schemas depend only on API version, not customer/credentials.
const resourceMetadataCache = new Map();

/**
 * Clear the in-process describe_resource cache (for tests).
 * @param {string} [resourceName]
 */
export function clearDescribeResourceCache(resourceName) {
  if (resourceName) {
    resourceMetadataCache.delete(resourceName);
  } else {
    resourceMetadataCache.clear();
  }
}

/**
 * Validate a Google Ads resource name before interpolating into a field query.
 * @param {string} resource
 * @returns {string}
 */
export function validateResourceName(resource) {
  if (typeof resource !== 'string' || !RESOURCE_NAME_PATTERN.test(resource)) {
    throw new Error(
      `Invalid resource name "${resource}". Must match ${RESOURCE_NAME_PATTERN.source} (e.g. "campaign", "ad_group", "ad_group_criterion").`
    );
  }
  return resource;
}

function normalizeDataType(rawType) {
  if (typeof rawType === 'number') {
    return enums.GoogleAdsFieldDataType?.[rawType] || String(rawType);
  }
  if (typeof rawType === 'string' && rawType.trim()) {
    return rawType.trim().toUpperCase();
  }
  return 'UNKNOWN';
}

function normalizeCategory(rawCategory) {
  if (typeof rawCategory === 'number') {
    return enums.GoogleAdsFieldCategory?.[rawCategory] || String(rawCategory);
  }
  if (typeof rawCategory === 'string' && rawCategory.trim()) {
    return rawCategory.trim().toUpperCase();
  }
  return 'UNKNOWN';
}

function normalizeFieldRecord(raw) {
  const name = raw?.name;
  if (!name) return null;

  const dataType = normalizeDataType(raw.data_type ?? raw.dataType);
  const enumValues = raw.enum_values ?? raw.enumValues;
  const repeated = Boolean(raw.is_repeated ?? raw.isRepeated);

  const field = {
    name,
    type: dataType,
    selectable: Boolean(raw.selectable),
    filterable: Boolean(raw.filterable),
    sortable: Boolean(raw.sortable),
    repeated,
  };

  if (Array.isArray(enumValues) && enumValues.length > 0) {
    field.enum_values = [...enumValues];
  }

  return field;
}

/**
 * Fetch and cache full unfiltered metadata for a Google Ads resource.
 * @param {string} resource
 * @param {Object} [_deps]
 * @returns {Promise<{ description: Object, cached: boolean }>}
 */
async function loadResourceMetadata(resource, _deps = {}) {
  const cached = resourceMetadataCache.get(resource);
  if (cached) {
    return { description: cached, cached: true };
  }

  const runFieldQuery = _deps.searchGoogleAdsFields || searchGoogleAdsFields;

  const resourceQuery =
    `SELECT name, category, metrics, segments, attribute_resources, selectable_with ` +
    `WHERE name = '${resource}'`;
  const fieldsQuery =
    `SELECT name, category, data_type, enum_values, selectable, filterable, sortable, is_repeated ` +
    `WHERE name LIKE '${resource}.%'`;

  const [resourceRows, fieldRows] = await Promise.all([
    runFieldQuery(resourceQuery),
    runFieldQuery(fieldsQuery),
  ]);

  const resourceRow = (resourceRows || []).find(r => r?.name === resource);
  const prefix = `${resource}.`;
  const fields = (fieldRows || [])
    .filter(r => typeof r?.name === 'string' && r.name.startsWith(prefix))
    .map(normalizeFieldRecord)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!resourceRow && fields.length === 0) {
    throw new Error(`Unknown Google Ads resource: "${resource}".`);
  }

  let metrics = [];
  let segments = [];
  let attributeResources = [];

  if (resourceRow) {
    const rawMetrics = resourceRow.metrics;
    const rawSegments = resourceRow.segments;
    const rawAttrResources = resourceRow.attribute_resources ?? resourceRow.attributeResources;

    if (Array.isArray(rawMetrics)) {
      metrics = [...new Set(rawMetrics)].sort();
    }
    if (Array.isArray(rawSegments)) {
      segments = [...new Set(rawSegments)].sort();
    }
    if (Array.isArray(rawAttrResources)) {
      attributeResources = [...new Set(rawAttrResources)].sort();
    }

    // Fallback when resourceRow omits metrics/segments fields (e.g., partial mocks)
    if (rawMetrics === undefined && rawSegments === undefined) {
      const selectableWithQuery =
        `SELECT name, category WHERE selectable_with CONTAINS ANY('${resource}')`;
      const compatibleRows = await runFieldQuery(selectableWithQuery);
      for (const row of compatibleRows || []) {
        const cat = normalizeCategory(row?.category);
        if (cat === 'METRIC' || row?.name?.startsWith('metrics.')) {
          metrics.push(row.name);
        } else if (cat === 'SEGMENT' || row?.name?.startsWith('segments.')) {
          segments.push(row.name);
        }
      }
      metrics = [...new Set(metrics)].sort();
      segments = [...new Set(segments)].sort();
    }
  }

  const description = {
    resource,
    fields,
    attribute_resources: attributeResources,
    metrics,
    segments,
  };

  resourceMetadataCache.set(resource, description);
  return { description, cached: false };
}

/**
 * Describe a Google Ads resource's fields, types, enum values, capabilities,
 * and compatible metrics and segments.
 *
 * @param {Object} params
 * @param {string} params.resource - Resource name matching ^[a-z][a-z0-9_]*$
 * @param {string} [params.filter] - Optional case-insensitive substring filter
 * @param {'auto'|'summary'|'full'} [params.detail='auto'] - Output verbosity
 * @param {boolean} [params.include_metrics] - Include compatible metric names (default: true in full mode, false in summary mode)
 * @param {boolean} [params.include_segments] - Include compatible segment names (default: true in full mode, false in summary mode)
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} MCP response
 */
export async function describeResource(params = {}, _deps = {}) {
  try {
    const rawResource = params.resource ?? params.resource_name;
    const resource = validateResourceName(rawResource);

    const filter = typeof params.filter === 'string' && params.filter.trim()
      ? params.filter.trim()
      : null;
    const filterLower = filter ? filter.toLowerCase() : null;

    const requestedDetail = params.detail ?? 'auto';
    if (!VALID_DETAIL_MODES.has(requestedDetail)) {
      throw new Error(`Invalid detail "${requestedDetail}". Must be "auto", "summary", or "full".`);
    }

    const summaryThreshold = _deps.summaryFieldThreshold ?? DESCRIBE_SUMMARY_FIELD_THRESHOLD;
    const { description, cached } = await loadResourceMetadata(resource, _deps);

    const matchesFilter = (name) => !filterLower || name.toLowerCase().includes(filterLower);
    const matchingFields = description.fields.filter(f => matchesFilter(f.name));

    const resolvedDetail = requestedDetail === 'auto'
      ? (!filter && matchingFields.length > summaryThreshold ? 'summary' : 'full')
      : requestedDetail;

    const includeMetrics = params.include_metrics !== undefined
      ? Boolean(params.include_metrics)
      : resolvedDetail === 'full';
    const includeSegments = params.include_segments !== undefined
      ? Boolean(params.include_segments)
      : resolvedDetail === 'full';

    const metrics = includeMetrics ? description.metrics.filter(matchesFilter) : [];
    const segments = includeSegments ? description.segments.filter(matchesFilter) : [];

    const data = resolvedDetail === 'summary'
      ? {
          resource,
          detail: 'summary',
          field_names: matchingFields.map(f => f.name),
          ...(description.attribute_resources.length > 0
            ? { attribute_resources: description.attribute_resources }
            : {}),
          metrics_count: description.metrics.length,
          segments_count: description.segments.length,
          ...(includeMetrics ? { metrics } : {}),
          ...(includeSegments ? { segments } : {}),
          hint:
            `Summary mode (${matchingFields.length} fields, ${description.metrics.length} metrics, ${description.segments.length} segments). ` +
            `Pass filter (e.g. "bidding", "status", "cost") for full types, enum_values, capabilities, and matching metrics/segments (served from cache with 0 API calls), or detail="full".`,
        }
      : {
          resource,
          detail: 'full',
          fields: matchingFields,
          ...(description.attribute_resources.length > 0
            ? { attribute_resources: description.attribute_resources }
            : {}),
          ...(includeMetrics ? { metrics } : {}),
          ...(includeSegments ? { segments } : {}),
        };

    const filterSuffix = filter ? ` matching "${filter}"` : '';
    const modeSuffix = resolvedDetail === 'summary' ? ' [summary mode]' : '';
    return formatSuccess({
      summary:
        `Described "${resource}"${filterSuffix}${modeSuffix}: ${matchingFields.length}/${description.fields.length} fields, ` +
        `${metrics.length}/${description.metrics.length} metrics, ` +
        `${segments.length}/${description.segments.length} segments`,
      data,
      metadata: {
        resource,
        detail: resolvedDetail,
        filter,
        field_count: matchingFields.length,
        total_fields: description.fields.length,
        metric_count: metrics.length,
        total_metrics: description.metrics.length,
        segment_count: segments.length,
        total_segments: description.segments.length,
        cached,
        login_customer_id: null,
        login_customer_source: 'not_applicable',
      },
    });
  } catch (error) {
    return formatError(error);
  }
}
