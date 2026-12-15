/**
 * Operation format transformation utility.
 * Converts standard Google Ads API format to canonical Opteo library format,
 * supports all v26 MutateOperation entity types, preserves temporary negative
 * resource IDs on create, and validates required campaign fields.
 */

import { transformImageAssetResource } from './image-asset.js';
import { extractGoogleAdsErrorDetails } from './response-format.js';

export const MAX_OPERATIONS_PER_PROPOSAL = 100;

/**
 * Valid bidding strategy fields for campaigns in Google Ads API v26.
 * Exactly ONE must be present for campaign creation.
 */
export const CAMPAIGN_BIDDING_STRATEGIES = [
  'manual_cpc',
  'manual_cpm',
  'manual_cpv',
  'manual_cpa',
  'maximize_conversions',
  'maximize_conversion_value',
  'target_cpa',
  'target_roas',
  'target_spend',
  'target_impression_share',
  'percent_cpc',
  'commission',
  'target_cpm',
  'fixed_cpm',
  'target_cpv',
  'target_cpc',
  'bidding_strategy', // Portfolio bidding strategy reference
];

/**
 * Explicit valid values for EU political advertising declaration.
 * Required for all campaign creation since API v19.2 (September 2025).
 * UNSPECIFIED (0) and UNKNOWN (1) are rejected — callers must make an explicit legal declaration.
 */
const VALID_EU_POLITICAL_ADVERTISING = new Set([
  'CONTAINS_EU_POLITICAL_ADVERTISING',
  'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
  2,
  3,
]);

/**
 * Resource name URL path segments to v26 MutateOperation entity type mapping.
 * Covers all Google Ads API v26 MutateOperation entities including PMax, assets,
 * asset sets, shared sets, bidding strategies, conversions, labels, and customizers.
 */
export const RESOURCE_PATH_TO_ENTITY = {
  // Campaigns & budgets
  'campaigns': 'campaign',
  'campaignBudgets': 'campaign_budget',
  'campaignCriteria': 'campaign_criterion',
  'campaignBidModifiers': 'campaign_bid_modifier',
  'campaignConversionGoals': 'campaign_conversion_goal',
  'campaignCustomizers': 'campaign_customizer',
  'campaignDrafts': 'campaign_draft',
  'campaignGroups': 'campaign_group',
  'campaignLabels': 'campaign_label',
  'campaignSharedSets': 'campaign_shared_set',
  'campaignAssets': 'campaign_asset',
  'campaignAssetSets': 'campaign_asset_set',
  // Ad groups & ads
  'adGroups': 'ad_group',
  'adGroupAds': 'ad_group_ad',
  'adGroupAdLabels': 'ad_group_ad_label',
  'adGroupAssets': 'ad_group_asset',
  'adGroupAssetSets': 'ad_group_asset_set',
  'adGroupBidModifiers': 'ad_group_bid_modifier',
  'adGroupCriteria': 'ad_group_criterion',
  'adGroupCriterionCustomizers': 'ad_group_criterion_customizer',
  'adGroupCriterionLabels': 'ad_group_criterion_label',
  'adGroupCustomizers': 'ad_group_customizer',
  'adGroupLabels': 'ad_group_label',
  'ads': 'ad',
  'adParameters': 'ad_parameter',
  // Performance Max & assets
  'assets': 'asset',
  'assetGroups': 'asset_group',
  'assetGroupAssets': 'asset_group_asset',
  'assetGroupListingGroupFilters': 'asset_group_listing_group_filter',
  'assetGroupSignals': 'asset_group_signal',
  'assetSets': 'asset_set',
  'assetSetAssets': 'asset_set_asset',
  // Bidding & audiences
  'audiences': 'audience',
  'biddingDataExclusions': 'bidding_data_exclusion',
  'biddingSeasonalityAdjustments': 'bidding_seasonality_adjustment',
  'biddingStrategies': 'bidding_strategy',
  // Conversions
  'conversionActions': 'conversion_action',
  'conversionCustomVariables': 'conversion_custom_variable',
  'conversionGoalCampaignConfigs': 'conversion_goal_campaign_config',
  'conversionValueRules': 'conversion_value_rule',
  'conversionValueRuleSets': 'conversion_value_rule_set',
  'customConversionGoals': 'custom_conversion_goal',
  // Account / customer level
  'customerAssets': 'customer_asset',
  'customerAssetSets': 'customer_asset_set',
  'customerConversionGoals': 'customer_conversion_goal',
  'customerCustomizers': 'customer_customizer',
  'customerLabels': 'customer_label',
  'customerNegativeCriteria': 'customer_negative_criterion',
  'customizerAttributes': 'customizer_attribute',
  // Experiments & keyword plans
  'experiments': 'experiment',
  'experimentArms': 'experiment_arm',
  'keywordPlans': 'keyword_plan',
  'keywordPlanCampaigns': 'keyword_plan_campaign',
  'keywordPlanCampaignKeywords': 'keyword_plan_campaign_keyword',
  'keywordPlanAdGroups': 'keyword_plan_ad_group',
  'keywordPlanAdGroupKeywords': 'keyword_plan_ad_group_keyword',
  // Shared sets, labels & remarketing
  'labels': 'label',
  'recommendationSubscriptions': 'recommendation_subscription',
  'remarketingActions': 'remarketing_action',
  'sharedSets': 'shared_set',
  'sharedCriteria': 'shared_criterion',
  'smartCampaignSettings': 'smart_campaign_setting',
  'userLists': 'user_list',
};

const VALID_OPERATIONS = new Set(['create', 'update', 'remove']);
const ENTITY_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Return true if a resource_name contains a temporary negative ID
 * used for atomic multi-resource creation (e.g. "customers/123/campaigns/-1"
 * or "customers/123/assetGroupListingGroupFilters/456~-1").
 * @param {string} resourceName
 * @returns {boolean}
 */
export function hasTemporaryResourceId(resourceName) {
  if (typeof resourceName !== 'string') return false;
  return /(?:\/|~)-\d+(?:$|~)/.test(resourceName);
}

/**
 * Extract entity type from resource_name URL pattern.
 * Supports both "customers/{id}" -> "customer" and "customers/{id}/{resourceType}/{...}".
 * @param {string} resourceName
 * @returns {string|null}
 */
export function inferEntityFromResourceName(resourceName) {
  if (!resourceName || typeof resourceName !== 'string') return null;

  const parts = resourceName.split('/');
  if (parts.length === 2 && parts[0] === 'customers' && /^\d+$/.test(parts[1])) {
    return 'customer';
  }
  if (parts.length >= 3 && parts[0] === 'customers') {
    const resourceType = parts[2];
    return Object.hasOwn(RESOURCE_PATH_TO_ENTITY, resourceType) ? RESOURCE_PATH_TO_ENTITY[resourceType] : null;
  }
  return null;
}

/**
 * Infer entity type from create operation structure.
 * Ordered from most specific (join/link resources) to general entities.
 * @param {Object} resource - The resource being created
 * @returns {string|null}
 */
export function inferEntityFromCreateResource(resource) {
  if (!resource || typeof resource !== 'object') return null;

  const keys = Object.keys(resource);
  const has = (k) => keys.includes(k);

  // Asset-link & PMax entities
  if (has('asset_group') && has('asset') && has('field_type')) return 'asset_group_asset';
  if (has('asset_group') && has('listing_source')) return 'asset_group_listing_group_filter';
  if (has('asset_group') && (has('audience') || has('search_theme'))) return 'asset_group_signal';
  if (has('campaign') && has('asset') && has('field_type')) return 'campaign_asset';
  if (has('ad_group') && has('asset') && has('field_type')) return 'ad_group_asset';
  if (has('asset_set') && has('asset')) return 'asset_set_asset';
  if (has('campaign') && has('asset_set')) return 'campaign_asset_set';
  if (has('asset') && has('field_type') && !has('campaign') && !has('ad_group') && !has('asset_group')) {
    return 'customer_asset';
  }

  // Shared-set links & criteria (must check campaign + shared_set BEFORE shared_criterion!)
  if (has('campaign') && has('shared_set')) return 'campaign_shared_set';
  if (has('shared_set')) return 'shared_criterion';
  if (has('name') && (resource.type === 'NEGATIVE_KEYWORDS' || resource.type === 'NEGATIVE_PLACEMENTS')) {
    return 'shared_set';
  }

  // Label links & labels
  if (has('campaign') && has('label')) return 'campaign_label';
  if (has('ad_group_ad') && has('label')) return 'ad_group_ad_label';
  if (has('ad_group_criterion') && has('label')) return 'ad_group_criterion_label';
  if (has('ad_group') && has('label')) return 'ad_group_label';
  if (has('name') && has('text_label')) return 'label';

  // Ad group ads & criteria
  if (has('ad_group') && has('ad')) return 'ad_group_ad';
  if (has('ad_group') && (has('keyword') || has('negative') || has('placement') || has('listing_group') || has('audience') || has('user_list'))) {
    return 'ad_group_criterion';
  }

  // Campaign criteria
  if (has('campaign') && (has('keyword') || has('negative') || has('location') || has('device') || has('ad_schedule')) && !has('advertising_channel_type')) {
    return 'campaign_criterion';
  }

  // PMax asset_group: has campaign + final_urls (or path1/path2) without ad_group or advertising_channel_type
  if (has('campaign') && (has('final_urls') || has('path1') || has('path2')) && !has('advertising_channel_type')) {
    return 'asset_group';
  }

  // Ad group: has campaign + name (and isn't a criterion/asset_group/campaign)
  if (has('campaign') && has('name') && !has('keyword') && !has('negative') && !has('advertising_channel_type')) {
    return 'ad_group';
  }

  // Campaign: has advertising_channel_type
  if (has('advertising_channel_type')) return 'campaign';

  // Campaign budget: has amount_micros (without cpc_bid_micros)
  if (has('amount_micros') && !has('cpc_bid_micros')) return 'campaign_budget';

  // Asset: has image_file_path or any *_asset payload field
  if (has('image_file_path') || keys.some(k => k.endsWith('_asset'))) return 'asset';

  // Conversion action: has type and category
  if (has('type') && has('category')) return 'conversion_action';

  // Portfolio bidding strategy
  if (
    has('name') &&
    !has('advertising_channel_type') &&
    (has('target_cpa') || has('target_roas') || has('maximize_conversions') ||
     has('maximize_conversion_value') || has('target_spend') || has('target_impression_share') ||
     has('enhanced_cpc'))
  ) {
    return 'bidding_strategy';
  }

  return null;
}

/**
 * Process campaign resource for CREATE operations.
 * - Requires an explicit contains_eu_political_advertising declaration
 * - Validates bidding strategy is present
 */
function processCampaignCreate(resource, index) {
  const warnings = [];
  const processedResource = { ...resource };

  const euValue = processedResource.contains_eu_political_advertising;
  if (!VALID_EU_POLITICAL_ADVERTISING.has(euValue)) {
    throw new Error(
      `Operation ${index}: Campaign CREATE requires an explicit contains_eu_political_advertising value ` +
      `('CONTAINS_EU_POLITICAL_ADVERTISING' or 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING').`
    );
  }

  const strategies = CAMPAIGN_BIDDING_STRATEGIES.filter(
    field => processedResource[field] != null
  );

  if (strategies.length > 1) {
    throw new Error(`Operation ${index}: Campaign CREATE requires exactly one bidding strategy.`);
  }
  if (strategies.length === 0) {
    throw new Error(
      `Operation ${index}: Campaign CREATE requires a bidding strategy. ` +
      `Set one of: ${CAMPAIGN_BIDDING_STRATEGIES.join(', ')}`
    );
  }

  return { resource: processedResource, warnings };
}

/**
 * Check if operation is already in Opteo format.
 * @param {Object} operation
 * @returns {boolean}
 */
export function isOpteoFormat(operation) {
  return !!(operation &&
    typeof operation.entity === 'string' &&
    operation.resource !== undefined);
}

/**
 * Get operation type from standard format operation.
 * @param {Object} operation
 * @returns {string|null}
 */
export function getStandardOperationType(operation) {
  if (!operation || typeof operation !== 'object') return null;
  if ('create' in operation) return 'create';
  if ('update' in operation) return 'update';
  if ('remove' in operation) return 'remove';
  return null;
}

/**
 * Transform standard format operation to Opteo format.
 */
function transformToOpteoFormat(operation, index) {
  const opType = getStandardOperationType(operation);

  if (!opType) {
    throw new Error(
      `Operation ${index}: Invalid format. Expected { create: {...} }, { update: {...} }, { remove: "..." }, ` +
      `or Opteo format { entity: "...", operation: "...", resource: {...} }`
    );
  }

  let entity = null;
  let resource = null;

  if (opType === 'remove') {
    const resourceName = operation.remove;
    if (typeof resourceName !== 'string') {
      throw new Error(`Operation ${index}: 'remove' value must be a resource_name string`);
    }
    entity = inferEntityFromResourceName(resourceName);
    resource = resourceName;
  } else {
    resource = operation[opType];
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
      throw new Error(`Operation ${index}: '${opType}' value must be an object`);
    }

    if (resource.resource_name) {
      entity = inferEntityFromResourceName(resource.resource_name);
    }

    if (!entity && opType === 'create') {
      entity = inferEntityFromCreateResource(resource);
    }
  }

  if (!entity && operation._entity) {
    entity = operation._entity;
  }

  if (operation._entity !== undefined && (typeof operation._entity !== 'string'
    || !ENTITY_NAME_PATTERN.test(operation._entity) || operation._entity !== entity)) {
    throw new Error(`Operation ${index}: Invalid or conflicting _entity hint.`);
  }
  if (!entity) {
    throw new Error(
      `Operation ${index}: Could not infer entity type. Please use Opteo format: ` +
      `{ entity: "campaign", operation: "${opType}", resource: {...} } ` +
      `or add "_entity" field to your operation.`
    );
  }

  // On CREATE, preserve temporary negative resource IDs (e.g. /-1, ~-1) for atomic
  // multi-resource creation across ALL entity types (campaigns, budgets, ad_groups,
  // assets, asset_groups, shared_sets, labels, etc.). Strip non-temporary positive
  // resource_name values since the API assigns real IDs on create.
  if (opType === 'create' && resource.resource_name) {
    if (!hasTemporaryResourceId(resource.resource_name)) {
      const { resource_name, ...resourceWithoutName } = resource;
      resource = resourceWithoutName;
    }
  }

  if (opType === 'create' && entity === 'asset') {
    const imageResult = transformImageAssetResource(resource);
    if (imageResult.error) {
      throw new Error(`Operation ${index}: ${imageResult.error}`);
    }
    if (imageResult.processed) {
      resource = imageResult.resource;
    }
  }

  let campaignWarnings = [];
  if (opType === 'create' && entity === 'campaign') {
    const campaignResult = processCampaignCreate(resource, index);
    resource = campaignResult.resource;
    campaignWarnings = campaignResult.warnings;
  }

  return {
    entity,
    operation: opType,
    resource,
    _campaignWarnings: campaignWarnings,
  };
}

/**
 * Transform operations array to canonical Opteo format.
 * Passes through Opteo format operations (normalizing defaults/images/campaign rules),
 * transforms standard format operations.
 *
 * @param {Array} operations - Array of operations (mixed formats allowed)
 * @param {{ maxOperations?: number, customerId?: string }} [options]
 * @returns {{ operations: Array, warnings: Array }}
 */
export function normalizeOperations(operations, { maxOperations, customerId } = {}) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error('operations array is required and must contain at least one operation');
  }

  if (maxOperations && operations.length > maxOperations) {
    throw new Error(
      `Too many operations: received ${operations.length}, maximum allowed per proposal is ${maxOperations}. Split into smaller batches.`
    );
  }

  const normalizedOps = [];
  const warnings = [];

  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    const actionKeys = op && typeof op === 'object'
      ? [...VALID_OPERATIONS].filter(key => Object.hasOwn(op, key)) : [];
    if (actionKeys.length > 1 || (actionKeys.length && ('operation' in op || 'resource' in op || 'entity' in op))) {
      throw new Error(`Operation ${i}: Specify exactly one action and use only one operation format.`);
    }

    if (isOpteoFormat(op)) {
      const operationType = op.operation === undefined ? 'create' : op.operation;
      if (!ENTITY_NAME_PATTERN.test(op.entity)) {
        throw new Error(`Operation ${i}: Invalid entity name "${op.entity}"`);
      }
      if (!VALID_OPERATIONS.has(operationType)) {
        throw new Error(`Operation ${i}: Invalid operation "${operationType}". Expected create, update, or remove.`);
      }

      if (operationType === 'remove') {
        const rn = typeof op.resource === 'string'
          ? op.resource
          : (op.resource && typeof op.resource === 'object' && !Array.isArray(op.resource)
            ? op.resource.resource_name
            : null);
        if (typeof rn !== 'string' || !rn.trim()) {
          throw new Error(`Operation ${i}: 'remove' resource must be a non-empty resource_name string`);
        }
      } else if (!op.resource || typeof op.resource !== 'object' || Array.isArray(op.resource)) {
        throw new Error(`Operation ${i}: '${operationType}' resource must be an object`);
      }

      const normalizedOp = {
        ...op,
        operation: operationType,
      };

      if (operationType === 'create' && normalizedOp.resource && typeof normalizedOp.resource === 'object' && normalizedOp.resource.resource_name) {
        if (!hasTemporaryResourceId(normalizedOp.resource.resource_name)) {
          const { resource_name, ...rest } = normalizedOp.resource;
          normalizedOp.resource = rest;
        }
      }

      if (op.entity === 'asset' && operationType === 'create' && op.resource?.image_file_path) {
        const imageResult = transformImageAssetResource(normalizedOp.resource);
        if (imageResult.error) {
          throw new Error(`Operation ${i}: ${imageResult.error}`);
        }
        if (imageResult.processed) {
          normalizedOp.resource = imageResult.resource;
        }
      }

      if (op.entity === 'campaign' && operationType === 'create' && normalizedOp.resource) {
        const campaignResult = processCampaignCreate(normalizedOp.resource, i);
        normalizedOp.resource = campaignResult.resource;
        warnings.push(...campaignResult.warnings);
      }

      if (operationType === 'remove' && normalizedOp.resource && typeof normalizedOp.resource === 'object') {
        normalizedOp.resource = normalizedOp.resource.resource_name || normalizedOp.resource;
      }

      normalizedOps.push(normalizedOp);
    } else {
      const transformed = transformToOpteoFormat(op, i);
      if (transformed._campaignWarnings?.length > 0) {
        warnings.push(...transformed._campaignWarnings);
      }
      const { _campaignWarnings, ...cleanTransformed } = transformed;
      normalizedOps.push(cleanTransformed);
      warnings.push(`Operation ${i}: Transformed from standard format (entity: ${cleanTransformed.entity})`);
    }
  }

  if (customerId) {
    for (const [i, op] of normalizedOps.entries()) {
      const name = op.operation === 'remove' ? op.resource : op.resource.resource_name;
      if (op.operation === 'update' && !name) {
        throw new Error(`Operation ${i}: update requires resource_name.`);
      }
      // Only the mutation target must belong to this customer. Nested references
      // can legitimately refer to a manager's shared resources.
      if (name !== undefined && (typeof name !== 'string' ||
        (name !== `customers/${customerId}` && !name.startsWith(`customers/${customerId}/`)))) {
        throw new Error(`Operation ${i}: target resource_name must belong to customer_id ${customerId}.`);
      }
    }
  }
  return { operations: normalizedOps, warnings };
}

/**
 * Extract resource_name from a single Google Ads MutateOperationResponse item.
 * @param {Object} item
 * @returns {string|null}
 */
export function extractResultResourceName(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.response && item[item.response]?.resource_name) {
    return item[item.response].resource_name;
  }
  if (typeof item.resource_name === 'string' && item.resource_name) {
    return item.resource_name;
  }
  for (const [key, value] of Object.entries(item)) {
    if (
      key.endsWith('_result') &&
      value &&
      typeof value === 'object' &&
      typeof value.resource_name === 'string' &&
      value.resource_name
    ) {
      return value.resource_name;
    }
  }
  return null;
}

/**
 * Extract the trailing entity ID segment from a Google Ads resource_name.
 * E.g. "customers/1234567890/campaigns/456" -> "456",
 * "customers/1234567890/adGroupCriteria/111~222" -> "111~222".
 * @param {string|null} resourceName
 * @returns {string|null}
 */
export function extractIdFromResourceName(resourceName) {
  if (typeof resourceName !== 'string' || !resourceName) return null;
  const parts = resourceName.split('/');
  return parts.length >= 2 ? parts[parts.length - 1] : null;
}

/**
 * Extract normalized, credential-redacted error entries from response.partial_failure_error.
 * Uses the shared error normalizer so partial failures and thrown errors apply the exact
 * same redaction and location extraction.
 * @param {Object|null|undefined} partialFailureError
 * @returns {Array<Object>}
 */
export function extractPartialFailureErrors(partialFailureError) {
  if (!partialFailureError) return [];
  const rawList = partialFailureError.errors?.length ? partialFailureError.errors : partialFailureError.details;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    if (!partialFailureError.code && !partialFailureError.message &&
        (Array.isArray(partialFailureError.errors) || Array.isArray(partialFailureError.details))) return [];
    return extractGoogleAdsErrorDetails({ errors: [{ message: partialFailureError.message || 'Undecoded partial failure from Google Ads',
      code: partialFailureError.code }] });
  }
  return extractGoogleAdsErrorDetails({ errors: rawList }).map(entry => ({
    message: entry.message,
    ...(entry.error_code !== undefined ? { error_code: entry.error_code } : {}),
    operation_index: entry.operation_index ?? -1,
    field_path: entry.field_path ?? null,
    trigger: entry.trigger ?? null,
  }));
}
