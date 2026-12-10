/**
 * Custom update_mask builder and mutation executor for Google Ads API v26.
 *
 * Why we build update_mask ourselves instead of relying on google-ads-api's getFieldMask:
 *   1. google-ads-api@26.1.0 emits the parent message name (e.g. "manual_cpc",
 *      "maximize_conversions", "maximize_conversion_value", "target_spend") for empty
 *      sub-objects `{}`. Google Ads API rejects parent message paths whenever the protobuf
 *      message defines subfields with FieldMaskError.FIELD_HAS_SUBFIELDS
 *      ("The field mask updated a field with subfields").
 *   2. Truly empty protobuf messages with zero subfields ("manual_cpm", "manual_cpv",
 *      "manual_cpa", "target_cpv", "enhanced_cpc") DO expect the parent path.
 *   3. google-ads-api@26.1.0 only skips camelCase "resourceName" and inadvertently includes
 *      snake_case "resource_name" in update_mask paths; we skip both.
 */

import { protobuf } from 'google-ads-api';

/**
 * Canonical leaf subfield path to emit in update_mask when a caller passes an empty
 * sub-object `{}` for a bidding strategy message that defines subfields in v26 protos.
 * Leaving the subfield unset inside `{}` with this leaf path in update_mask is the
 * documented Google Ads API idiom for switching to the strategy with default/unset subfields.
 */
export const EMPTY_SUBOBJECT_LEAF_PATHS = {
  manual_cpc: 'manual_cpc.enhanced_cpc_enabled',
  maximize_conversions: 'maximize_conversions.target_cpa_micros',
  maximize_conversion_value: 'maximize_conversion_value.target_roas',
  target_spend: 'target_spend.cpc_bid_ceiling_micros',
  percent_cpc: 'percent_cpc.enhanced_cpc_enabled',
  target_cpa: 'target_cpa.target_cpa_micros',
  target_roas: 'target_roas.target_roas',
  target_cpc: 'target_cpc.target_cpc_micros',
  commission: 'commission.commission_rate_micros',
};

const BIDDING_MASK_ENTITIES = new Set(['campaign', 'bidding_strategy']);

function toSnakeCase(str) {
  return String(str)
    .replace(/\s+/g, '_')
    .replace(/(?<!(^|_))([A-Z])/g, (m) => `_${m}`)
    .toLowerCase();
}

function isPlainNestedMessage(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(typeof value.toNumber === 'function' && typeof value.low === 'number' && typeof value.high === 'number')
  );
}

/**
 * Build Google Ads API update_mask paths for an update resource object.
 *
 * @param {Object} resource
 * @param {{ entity?: string }} [options]
 * @returns {string[]}
 */
export function buildUpdateMaskPaths(resource, { entity } = {}) {
  if (!resource || typeof resource !== 'object') {
    return [];
  }

  const allowBiddingLeafExpansion = !entity || BIDDING_MASK_ENTITIES.has(entity);
  const ancestors = new Set();

  function walk(obj, prefix) {
    if (ancestors.has(obj)) {
      throw new Error('Cannot build a field mask from an object containing a circular reference');
    }
    ancestors.add(obj);
    const paths = [];

    for (const key of Object.keys(obj)) {
      if (key === 'resource_name' || key === 'resourceName') {
        continue;
      }
      const value = obj[key];
      if (value === undefined) {
        continue;
      }

      const fieldKey = toSnakeCase(key);
      const fullPath = prefix ? `${prefix}.${fieldKey}` : fieldKey;

      if (isPlainNestedMessage(value)) {
        const definedKeys = Object.keys(value).filter((k) => value[k] !== undefined);
        if (definedKeys.length === 0) {
          if (allowBiddingLeafExpansion && Object.prototype.hasOwnProperty.call(EMPTY_SUBOBJECT_LEAF_PATHS, fullPath)) {
            paths.push(EMPTY_SUBOBJECT_LEAF_PATHS[fullPath]);
          } else {
            paths.push(fullPath);
          }
        } else {
          paths.push(...walk(value, fullPath));
        }
      } else {
        paths.push(fullPath);
      }
    }

    ancestors.delete(obj);
    return paths;
  }

  return walk(resource, '');
}

/**
 * Patch update_mask on every `update` MutateOperation in a MutateGoogleAdsRequest.
 * Mutates `request.mutate_operations` in place and returns `request`.
 *
 * @param {Object} request - MutateGoogleAdsRequest built by Customer.buildMutationRequestAndService
 * @param {Array<{ entity: string, operation?: string, resource: any }>} normalizedOps
 * @returns {Object}
 */
export function applyCustomUpdateMasks(request, normalizedOps) {
  const mutateOperations = request?.mutate_operations;
  if (!Array.isArray(mutateOperations)) {
    return request;
  }

  for (let i = 0; i < normalizedOps.length && i < mutateOperations.length; i++) {
    const op = normalizedOps[i];
    if (op?.operation !== 'update') continue;

    const opKey = `${op.entity}_operation`;
    const innerOp = mutateOperations[i]?.[opKey];
    if (!innerOp) continue;

    const paths = buildUpdateMaskPaths(op.resource, { entity: op.entity });
    innerOp.update_mask = new protobuf.FieldMask({ paths });
  }

  return request;
}

/**
 * Execute GoogleAdsService.Mutate with custom update_mask construction on real
 * google-ads-api Customer instances, while remaining transparently compatible with
 * lightweight test mocks that only implement `customer.mutateResources`.
 *
 * @param {Object} customer - Resolved Google Ads Customer client (or mock)
 * @param {Array<Object>} normalizedOps - Canonical Opteo-format operations
 * @param {{ partial_failure?: boolean, validate_only?: boolean }} [mutateOptions]
 * @returns {Promise<Object>}
 */
export async function mutateResourcesWithFieldMasks(customer, normalizedOps, mutateOptions = {}) {
  if (typeof customer?.buildMutationRequestAndService !== 'function') {
    return customer.mutateResources(normalizedOps, mutateOptions);
  }

  const { service, request } = customer.buildMutationRequestAndService(normalizedOps, mutateOptions);
  applyCustomUpdateMasks(request, normalizedOps);

  try {
    const [response] = await service.mutate(request, {
      otherArgs: { headers: customer.callHeaders },
    });
    return request.partial_failure
      ? customer.decodePartialFailureError(response)
      : response;
  } catch (mutateError) {
    throw typeof customer.getGoogleAdsError === 'function'
      ? customer.getGoogleAdsError(mutateError)
      : mutateError;
  }
}
