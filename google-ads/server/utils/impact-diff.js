/**
 * Before -> after diff engine for propose_changes.
 *
 * Supports a documented core set of 14 common Google Ads entity types.
 * Entities outside this set are explicitly marked diff_status: 'unknown' on update/remove.
 *
 * Guarantees:
 *   1. Oneof field groups (campaign bidding strategy, portfolio bidding scheme) are read
 *      in full across all v26 branches/fields so "before" displays the complete old setting.
 *   2. Dynamic projection: any valid mutable leaf fields touched by an update are added
 *      to the SELECT query (falling back to the base projection if Google rejects a write-only
 *      field), and any unread field is explicitly marked 'unknown' (never fabricated as null).
 *   3. Update-mask semantics: partial nested object updates merge unchanged sibling fields
 *      from "before" into "after" (while empty sub-objects like manual_cpc: {} or switching
 *      oneof branches replace the branch cleanly).
 *   4. Factual currency-unit display and non-blocking >=10x / <=0.1x magnitude warnings on
 *      money *_micros fields (keeping raw micros intact in before/after).
 */

import { enums } from 'google-ads-api';
import { CAMPAIGN_BIDDING_STRATEGIES } from './operation-transform.js';
import { buildUpdateMaskPaths } from './field-mask.js';

const SAFE_RESOURCE_NAME_RE = /^customers\/\d+\/[A-Za-z0-9_]+\/[A-Za-z0-9_~-]+$/;
const SAFE_GAQL_FIELD_PATH_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

const CAMPAIGN_BIDDING_ONEOF_SET = new Set(CAMPAIGN_BIDDING_STRATEGIES);
const PORTFOLIO_BIDDING_ONEOF_SET = new Set([
  'enhanced_cpc',
  'maximize_conversions',
  'maximize_conversion_value',
  'target_cpa',
  'target_roas',
  'target_spend',
  'target_impression_share',
]);

/**
 * Core entity diff specifications.
 * Every GAQL field listed here was verified against google-ads-api v26 fields.d.ts.
 */
export const CORE_DIFF_ENTITIES = {
  campaign: {
    from: 'campaign',
    resourceNameField: 'campaign.resource_name',
    selectFields: [
      'campaign.resource_name',
      'campaign.id',
      'campaign.name',
      'campaign.status',
      'campaign.advertising_channel_type',
      'campaign.campaign_budget',
      'campaign.start_date_time',
      'campaign.end_date_time',
      'campaign.contains_eu_political_advertising',
      'campaign.bidding_strategy_type',
      'campaign.bidding_strategy',
      'campaign.manual_cpa',
      'campaign.manual_cpc.enhanced_cpc_enabled',
      'campaign.manual_cpm',
      'campaign.manual_cpv',
      'campaign.maximize_conversions.target_cpa_micros',
      'campaign.maximize_conversion_value.target_roas',
      'campaign.maximize_conversion_value.target_roas_tolerance_percent_millis',
      'campaign.target_cpa.target_cpa_micros',
      'campaign.target_cpa.cpc_bid_ceiling_micros',
      'campaign.target_cpa.cpc_bid_floor_micros',
      'campaign.target_roas.target_roas',
      'campaign.target_roas.cpc_bid_ceiling_micros',
      'campaign.target_roas.cpc_bid_floor_micros',
      'campaign.target_roas.target_roas_tolerance_percent_millis',
      'campaign.target_spend.target_spend_micros',
      'campaign.target_spend.cpc_bid_ceiling_micros',
      'campaign.target_impression_share.location',
      'campaign.target_impression_share.location_fraction_micros',
      'campaign.target_impression_share.cpc_bid_ceiling_micros',
      'campaign.percent_cpc.cpc_bid_ceiling_micros',
      'campaign.percent_cpc.enhanced_cpc_enabled',
      'campaign.commission.commission_rate_micros',
      'campaign.target_cpc.target_cpc_micros',
      'campaign.target_cpv',
      'campaign.target_cpm.target_frequency_goal.target_count',
      'campaign.target_cpm.target_frequency_goal.time_unit',
      'campaign.fixed_cpm.goal',
      'campaign.fixed_cpm.target_frequency_info.target_count',
      'campaign.fixed_cpm.target_frequency_info.time_unit',
      'campaign.network_settings.target_google_search',
      'campaign.network_settings.target_search_network',
      'campaign.network_settings.target_content_network',
    ],
    enumFields: {
      status: 'CampaignStatus',
      advertising_channel_type: 'AdvertisingChannelType',
      bidding_strategy_type: 'BiddingStrategyType',
      contains_eu_political_advertising: 'EuPoliticalAdvertisingStatus',
      'target_impression_share.location': 'TargetImpressionShareLocation',
      'fixed_cpm.goal': 'FixedCpmGoal',
      'fixed_cpm.target_frequency_info.time_unit': 'FixedCpmTargetFrequencyTimeUnit',
      'target_cpm.target_frequency_goal.time_unit': 'TargetFrequencyTimeUnit',
    },
    oneofGroups: [
      {
        name: 'bidding_strategy',
        fields: CAMPAIGN_BIDDING_ONEOF_SET,
        typeField: 'bidding_strategy_type',
      },
    ],
    removeSummaryFields: ['name', 'status', 'advertising_channel_type', 'campaign_budget', 'bidding_strategy_type'],
  },

  campaign_budget: {
    from: 'campaign_budget',
    resourceNameField: 'campaign_budget.resource_name',
    selectFields: [
      'campaign_budget.resource_name',
      'campaign_budget.id',
      'campaign_budget.name',
      'campaign_budget.amount_micros',
      'campaign_budget.delivery_method',
      'campaign_budget.explicitly_shared',
      'campaign_budget.status',
      'campaign_budget.period',
      'campaign_budget.reference_count',
    ],
    enumFields: {
      status: 'BudgetStatus',
      delivery_method: 'BudgetDeliveryMethod',
      period: 'BudgetPeriod',
    },
    removeSummaryFields: ['name', 'amount_micros', 'delivery_method', 'explicitly_shared', 'status'],
  },

  ad_group: {
    from: 'ad_group',
    resourceNameField: 'ad_group.resource_name',
    selectFields: [
      'ad_group.resource_name',
      'ad_group.id',
      'ad_group.name',
      'ad_group.status',
      'ad_group.campaign',
      'ad_group.type',
      'ad_group.cpc_bid_micros',
      'ad_group.cpm_bid_micros',
      'ad_group.target_cpa_micros',
      'ad_group.target_roas',
      'ad_group.ad_rotation_mode',
    ],
    enumFields: {
      status: 'AdGroupStatus',
      type: 'AdGroupType',
      ad_rotation_mode: 'AdGroupAdRotationMode',
    },
    removeSummaryFields: ['name', 'status', 'campaign', 'cpc_bid_micros', 'target_cpa_micros', 'target_roas'],
  },

  ad_group_criterion: {
    from: 'ad_group_criterion',
    resourceNameField: 'ad_group_criterion.resource_name',
    selectFields: [
      'ad_group_criterion.resource_name',
      'ad_group_criterion.criterion_id',
      'ad_group_criterion.ad_group',
      'ad_group_criterion.status',
      'ad_group_criterion.negative',
      'ad_group_criterion.type',
      'ad_group_criterion.cpc_bid_micros',
      'ad_group_criterion.bid_modifier',
      'ad_group_criterion.keyword.text',
      'ad_group_criterion.keyword.match_type',
      'ad_group_criterion.listing_group.type',
      'ad_group_criterion.listing_group.parent_ad_group_criterion',
      'ad_group_criterion.final_urls',
    ],
    enumFields: {
      status: 'AdGroupCriterionStatus',
      type: 'CriterionType',
      'keyword.match_type': 'KeywordMatchType',
      'listing_group.type': 'ListingGroupType',
    },
    removeSummaryFields: ['ad_group', 'status', 'negative', 'type', 'keyword', 'cpc_bid_micros'],
  },

  campaign_criterion: {
    from: 'campaign_criterion',
    resourceNameField: 'campaign_criterion.resource_name',
    selectFields: [
      'campaign_criterion.resource_name',
      'campaign_criterion.criterion_id',
      'campaign_criterion.campaign',
      'campaign_criterion.status',
      'campaign_criterion.negative',
      'campaign_criterion.type',
      'campaign_criterion.bid_modifier',
      'campaign_criterion.keyword.text',
      'campaign_criterion.keyword.match_type',
      'campaign_criterion.location.geo_target_constant',
      'campaign_criterion.device.type',
    ],
    enumFields: {
      status: 'CampaignCriterionStatus',
      type: 'CriterionType',
      'keyword.match_type': 'KeywordMatchType',
      'device.type': 'Device',
    },
    removeSummaryFields: ['campaign', 'status', 'negative', 'type', 'keyword', 'location', 'device', 'bid_modifier'],
  },

  ad_group_ad: {
    from: 'ad_group_ad',
    resourceNameField: 'ad_group_ad.resource_name',
    selectFields: [
      'ad_group_ad.resource_name',
      'ad_group_ad.ad_group',
      'ad_group_ad.status',
      'ad_group_ad.ad.resource_name',
      'ad_group_ad.ad.id',
      'ad_group_ad.ad.type',
      'ad_group_ad.ad.final_urls',
    ],
    enumFields: {
      status: 'AdGroupAdStatus',
      'ad.type': 'AdType',
    },
    removeSummaryFields: ['ad_group', 'status', 'ad'],
  },

  ad: {
    from: 'ad',
    resourceNameField: 'ad.resource_name',
    selectFields: [
      'ad.resource_name',
      'ad.id',
      'ad.type',
      'ad.final_urls',
      'ad.responsive_search_ad.headlines',
      'ad.responsive_search_ad.descriptions',
    ],
    enumFields: {
      type: 'AdType',
    },
    removeSummaryFields: ['id', 'type', 'final_urls', 'responsive_search_ad'],
  },

  bidding_strategy: {
    from: 'bidding_strategy',
    resourceNameField: 'bidding_strategy.resource_name',
    selectFields: [
      'bidding_strategy.resource_name',
      'bidding_strategy.id',
      'bidding_strategy.name',
      'bidding_strategy.status',
      'bidding_strategy.type',
      'bidding_strategy.campaign_count',
      'bidding_strategy.enhanced_cpc',
      'bidding_strategy.target_cpa.target_cpa_micros',
      'bidding_strategy.target_cpa.cpc_bid_ceiling_micros',
      'bidding_strategy.target_cpa.cpc_bid_floor_micros',
      'bidding_strategy.target_roas.target_roas',
      'bidding_strategy.target_roas.cpc_bid_ceiling_micros',
      'bidding_strategy.target_roas.cpc_bid_floor_micros',
      'bidding_strategy.target_roas.target_roas_tolerance_percent_millis',
      'bidding_strategy.maximize_conversions.target_cpa_micros',
      'bidding_strategy.maximize_conversions.cpc_bid_ceiling_micros',
      'bidding_strategy.maximize_conversions.cpc_bid_floor_micros',
      'bidding_strategy.maximize_conversion_value.target_roas',
      'bidding_strategy.maximize_conversion_value.cpc_bid_ceiling_micros',
      'bidding_strategy.maximize_conversion_value.cpc_bid_floor_micros',
      'bidding_strategy.maximize_conversion_value.target_roas_tolerance_percent_millis',
      'bidding_strategy.target_spend.target_spend_micros',
      'bidding_strategy.target_spend.cpc_bid_ceiling_micros',
      'bidding_strategy.target_impression_share.location',
      'bidding_strategy.target_impression_share.location_fraction_micros',
      'bidding_strategy.target_impression_share.cpc_bid_ceiling_micros',
    ],
    enumFields: {
      status: 'BiddingStrategyStatus',
      type: 'BiddingStrategyType',
      'target_impression_share.location': 'TargetImpressionShareLocation',
    },
    oneofGroups: [
      {
        name: 'scheme',
        fields: PORTFOLIO_BIDDING_ONEOF_SET,
        typeField: 'type',
      },
    ],
    removeSummaryFields: ['name', 'status', 'type', 'campaign_count'],
  },

  shared_set: {
    from: 'shared_set',
    resourceNameField: 'shared_set.resource_name',
    selectFields: [
      'shared_set.resource_name',
      'shared_set.id',
      'shared_set.name',
      'shared_set.type',
      'shared_set.status',
      'shared_set.member_count',
      'shared_set.reference_count',
    ],
    enumFields: {
      status: 'SharedSetStatus',
      type: 'SharedSetType',
    },
    removeSummaryFields: ['name', 'type', 'status', 'member_count', 'reference_count'],
  },

  campaign_shared_set: {
    from: 'campaign_shared_set',
    resourceNameField: 'campaign_shared_set.resource_name',
    selectFields: [
      'campaign_shared_set.resource_name',
      'campaign_shared_set.campaign',
      'campaign_shared_set.shared_set',
      'campaign_shared_set.status',
    ],
    enumFields: {
      status: 'CampaignSharedSetStatus',
    },
    removeSummaryFields: ['campaign', 'shared_set', 'status'],
  },

  shared_criterion: {
    from: 'shared_criterion',
    resourceNameField: 'shared_criterion.resource_name',
    selectFields: [
      'shared_criterion.resource_name',
      'shared_criterion.criterion_id',
      'shared_criterion.shared_set',
      'shared_criterion.type',
      'shared_criterion.negative',
      'shared_criterion.keyword.text',
      'shared_criterion.keyword.match_type',
      'shared_criterion.placement.url',
      'shared_criterion.youtube_video.video_id',
      'shared_criterion.youtube_channel.channel_id',
      'shared_criterion.mobile_application.app_id',
      'shared_criterion.mobile_application.name',
      'shared_criterion.mobile_app_category.mobile_app_category_constant',
      'shared_criterion.brand.display_name',
    ],
    enumFields: {
      type: 'CriterionType',
      'keyword.match_type': 'KeywordMatchType',
    },
    removeSummaryFields: [
      'shared_set',
      'type',
      'negative',
      'keyword',
      'placement',
      'youtube_video',
      'youtube_channel',
      'mobile_application',
      'mobile_app_category',
      'brand',
    ],
  },

  customer_negative_criterion: {
    from: 'customer_negative_criterion',
    resourceNameField: 'customer_negative_criterion.resource_name',
    selectFields: [
      'customer_negative_criterion.resource_name',
      'customer_negative_criterion.id',
      'customer_negative_criterion.type',
      'customer_negative_criterion.negative_keyword_list.shared_set',
      'customer_negative_criterion.placement_list.shared_set',
      'customer_negative_criterion.placement.url',
      'customer_negative_criterion.ip_block.ip_address',
      'customer_negative_criterion.content_label.type',
      'customer_negative_criterion.youtube_video.video_id',
      'customer_negative_criterion.youtube_channel.channel_id',
      'customer_negative_criterion.mobile_application.app_id',
      'customer_negative_criterion.mobile_application.name',
      'customer_negative_criterion.mobile_app_category.mobile_app_category_constant',
    ],
    enumFields: {
      type: 'CriterionType',
      'content_label.type': 'ContentLabelType',
    },
    removeSummaryFields: [
      'type',
      'negative_keyword_list',
      'placement_list',
      'placement',
      'ip_block',
      'content_label',
      'youtube_video',
      'youtube_channel',
      'mobile_application',
      'mobile_app_category',
    ],
  },

  asset_group: {
    from: 'asset_group',
    resourceNameField: 'asset_group.resource_name',
    selectFields: [
      'asset_group.resource_name',
      'asset_group.id',
      'asset_group.campaign',
      'asset_group.name',
      'asset_group.status',
      'asset_group.final_urls',
      'asset_group.path1',
      'asset_group.path2',
    ],
    enumFields: {
      status: 'AssetGroupStatus',
    },
    removeSummaryFields: ['name', 'campaign', 'status', 'final_urls'],
  },

  conversion_action: {
    from: 'conversion_action',
    resourceNameField: 'conversion_action.resource_name',
    selectFields: [
      'conversion_action.resource_name',
      'conversion_action.id',
      'conversion_action.name',
      'conversion_action.status',
      'conversion_action.type',
      'conversion_action.category',
      'conversion_action.primary_for_goal',
      'conversion_action.include_in_conversions_metric',
      'conversion_action.counting_type',
      'conversion_action.click_through_lookback_window_days',
      'conversion_action.view_through_lookback_window_days',
      'conversion_action.value_settings.default_value',
      'conversion_action.value_settings.always_use_default_value',
      'conversion_action.value_settings.default_currency_code',
    ],
    enumFields: {
      status: 'ConversionActionStatus',
      type: 'ConversionActionType',
      category: 'ConversionActionCategory',
      counting_type: 'ConversionActionCountingType',
    },
    removeSummaryFields: ['name', 'status', 'type', 'category', 'primary_for_goal'],
  },
};

export const DOCUMENTED_CORE_DIFF_ENTITIES = Object.keys(CORE_DIFF_ENTITIES);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val) && !ArrayBuffer.isView(val);
}

/**
 * Collect leaf field paths matching google-ads-api's recursiveFieldMaskSearch semantics.
 * Empty plain objects (e.g. manual_cpc: {}) emit the parent key itself.
 */
function collectTouchedLeafPaths(obj, prefix = '') {
  if (!isPlainObject(obj)) return [];
  const paths = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'resource_name' || value === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      const keys = Object.keys(value).filter(k => value[k] !== undefined);
      if (keys.length === 0) {
        paths.push(path);
      } else {
        paths.push(...collectTouchedLeafPaths(value, path));
      }
    } else {
      paths.push(path);
    }
  }
  return paths;
}

/**
 * Delete a nested leaf field from a cloned object along a relative dotted path.
 */
function deleteNestedPath(obj, relativePath) {
  const parts = relativePath.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cursor[parts[i]])) return;
    cursor = cursor[parts[i]];
  }
  delete cursor[parts[parts.length - 1]];
}

/**
 * Merge a partial nested update payload into its corresponding before-state object
 * following the exact update_mask produced by buildUpdateMaskPaths:
 * - Empty plain objects ({}) replace the branch when the mask targets the parent path
 *   (or when switching from an inactive branch), OR clear only the specific leaf paths
 *   emitted by buildUpdateMaskPaths when updating an already-active branch (preserving
 *   untouched sibling fields like bid ceilings/floors).
 * - Non-empty plain objects update only specified leaf keys and preserve untouched siblings.
 * - Arrays and primitives replace the value directly.
 */
function mergeNestedAfterWithBefore(beforeVal, afterVal, maskPathSet = null, currentPath = '') {
  if (!isPlainObject(afterVal)) {
    return afterVal;
  }
  const afterKeys = Object.keys(afterVal).filter(k => afterVal[k] !== undefined);
  if (afterKeys.length === 0) {
    if (!isPlainObject(beforeVal)) {
      return {};
    }
    if (maskPathSet && currentPath) {
      if (maskPathSet.has(currentPath)) {
        return {};
      }
      const prefix = `${currentPath}.`;
      const maskedLeaves = [...maskPathSet].filter(p => p.startsWith(prefix));
      if (maskedLeaves.length > 0) {
        const merged = structuredClone(beforeVal);
        for (const leaf of maskedLeaves) {
          deleteNestedPath(merged, leaf.slice(prefix.length));
        }
        return merged;
      }
    }
    return {};
  }
  if (!isPlainObject(beforeVal)) {
    return afterVal;
  }

  const merged = structuredClone(beforeVal);
  for (const key of afterKeys) {
    const childPath = currentPath ? `${currentPath}.${key}` : key;
    merged[key] = mergeNestedAfterWithBefore(beforeVal[key], afterVal[key], maskPathSet, childPath);
  }
  return merged;
}

function normalizeEnumValue(enumName, val) {
  if (typeof val === 'number' && enums[enumName]?.[val] !== undefined) {
    return enums[enumName][val];
  }
  return val;
}

function normalizeRecordEnums(record, enumFields = {}) {
  if (!record || typeof record !== 'object') return record;
  const clone = structuredClone(record);

  for (const [path, enumName] of Object.entries(enumFields)) {
    const parts = path.split('.');
    let cursor = clone;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cursor || typeof cursor !== 'object') {
        cursor = null;
        break;
      }
      cursor = cursor[parts[i]];
    }
    const leaf = parts[parts.length - 1];
    if (cursor && typeof cursor === 'object' && cursor[leaf] !== undefined) {
      cursor[leaf] = normalizeEnumValue(enumName, cursor[leaf]);
    }
  }

  return clone;
}

/**
 * Summarize large binary/base64 payloads (e.g., image_asset.data) in diff output.
 */
function sanitizeDiffValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sanitizeDiffValue);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'data' && typeof v === 'string' && v.length > 128) {
      out[k] = `<base64 ${v.length} chars>`;
    } else {
      out[k] = sanitizeDiffValue(v);
    }
  }
  return out;
}

function isNonEmptyObject(val) {
  if (!isPlainObject(val)) return false;
  return Object.values(val).some(v => v !== undefined && v !== null);
}

/**
 * Extract full current setting of a oneof group from a fetched entity record.
 */
function extractOneofBefore(beforeRecord, group) {
  const snapshot = {};
  if (group.typeField && beforeRecord[group.typeField] !== undefined && beforeRecord[group.typeField] !== null) {
    snapshot.type = beforeRecord[group.typeField];
  }
  for (const fieldName of group.fields) {
    const val = beforeRecord[fieldName];
    if (val === undefined || val === null) continue;
    if (typeof val === 'object' && !Array.isArray(val)) {
      if (isNonEmptyObject(val)) {
        snapshot[fieldName] = val;
      }
    } else if (val !== '') {
      snapshot[fieldName] = val;
    }
  }
  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

/**
 * Extract proposed setting of a oneof group from an update resource payload,
 * preserving untouched sibling fields when updating within the same active oneof branch
 * according to the exact update_mask sent by apply_changes.
 */
function extractOneofAfter(beforeRecord, afterResource, group, maskPathSet = null) {
  const snapshot = {};
  for (const fieldName of group.fields) {
    if (afterResource[fieldName] === undefined) continue;
    const beforeBranch = beforeRecord?.[fieldName];
    const afterBranch = afterResource[fieldName];
    // Preserve untouched sibling fields only when the same nested branch was already active
    if (isPlainObject(beforeBranch) && isNonEmptyObject(beforeBranch) && isPlainObject(afterBranch)) {
      snapshot[fieldName] = mergeNestedAfterWithBefore(beforeBranch, afterBranch, maskPathSet, fieldName);
    } else {
      snapshot[fieldName] = afterBranch;
    }
  }
  return snapshot;
}

/**
 * Check whether a leaf path (relative to entity root) was covered by the GAQL SELECT fields.
 */
function isLeafPathSelected(leafPath, selectedRelativePaths) {
  if (selectedRelativePaths.has(leafPath)) return true;
  // Also allow parent-message selection (e.g. campaign.manual_cpa or bidding_strategy.enhanced_cpc)
  const parts = leafPath.split('.');
  for (let i = parts.length - 1; i >= 1; i--) {
    if (selectedRelativePaths.has(parts.slice(0, i).join('.'))) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a relative dotted path exists with a defined value on an object.
 */
function hasNestedPath(obj, relativePath) {
  let cursor = obj;
  for (const part of relativePath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || cursor[part] === undefined) {
      return false;
    }
    cursor = cursor[part];
  }
  return true;
}

/**
 * Mark an unread nested leaf path as 'unknown' inside a cloned before-state object.
 */
function setNestedUnknown(obj, relativePath) {
  const parts = relativePath.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!isPlainObject(cursor[p])) {
      cursor[p] = {};
    }
    cursor = cursor[p];
  }
  cursor[parts[parts.length - 1]] = 'unknown';
}

/**
 * Return any touched leaf paths on a top-level field that were neither selected
 * in the GAQL before-state query nor already present on beforeRecord.
 */
function getUnreadLeafPaths(field, afterVal, beforeRecord, selectedRelativePaths) {
  const leafPaths = isPlainObject(afterVal)
    ? collectTouchedLeafPaths({ [field]: afterVal })
    : [field];
  return leafPaths.filter(
    lp => !isLeafPathSelected(lp, selectedRelativePaths) && !hasNestedPath(beforeRecord, lp)
  );
}

/**
 * Batch-fetch current entity rows for all update/remove operations targeting core entities.
 * Dynamically includes valid mutable leaf paths touched by updates, falling back to the
 * base projection if Google rejects an extra field (recording exactly which paths were selected).
 * Never throws: failures are recorded per entity type so proposals still succeed with 'unknown'.
 *
 * @param {Object} customer - Resolved Google Ads Customer client
 * @param {Array} normalizedOps
 * @returns {Promise<{
 *   recordsByResourceName: Map<string, Object>,
 *   selectedPathsByEntity: Map<string, Set<string>>,
 *   warnings: string[]
 * }>}
 */
async function fetchBeforeStates(customer, normalizedOps) {
  const resourceNamesByEntity = new Map();
  const extraPathsByEntity = new Map();

  for (const op of normalizedOps) {
    if (op.operation !== 'update' && op.operation !== 'remove') continue;
    const spec = CORE_DIFF_ENTITIES[op.entity];
    if (!spec) continue;

    const rn = op.operation === 'remove'
      ? (typeof op.resource === 'string' ? op.resource : op.resource?.resource_name)
      : op.resource?.resource_name;

    if (typeof rn !== 'string' || !SAFE_RESOURCE_NAME_RE.test(rn)) continue;

    if (!resourceNamesByEntity.has(op.entity)) {
      resourceNamesByEntity.set(op.entity, new Set());
      extraPathsByEntity.set(op.entity, new Set());
    }
    resourceNamesByEntity.get(op.entity).add(rn);

    if (op.operation === 'update' && isPlainObject(op.resource)) {
      const baseSet = new Set(spec.selectFields);
      const touchedLeaves = collectTouchedLeafPaths(op.resource);
      for (const leaf of touchedLeaves) {
        if (!SAFE_GAQL_FIELD_PATH_RE.test(leaf)) continue;
        const qualified = `${spec.from}.${leaf}`;
        const childPrefix = `${qualified}.`;
        // Skip fields already in baseSet AND parent messages whose leaf subfields are
        // already projected in spec.selectFields (e.g. empty bidding sub-objects like
        // manual_cpc: {} where campaign.manual_cpc is not a selectable GAQL field).
        const coveredByBaseChildren = spec.selectFields.some(sf => sf.startsWith(childPrefix));
        if (!baseSet.has(qualified) && !coveredByBaseChildren) {
          extraPathsByEntity.get(op.entity).add(qualified);
        }
      }
    }
  }

  const recordsByResourceName = new Map();
  const selectedPathsByEntity = new Map();
  const warnings = [];

  for (const [entity, rnSet] of resourceNamesByEntity.entries()) {
    const spec = CORE_DIFF_ENTITIES[entity];
    const rns = [...rnSet];
    const inList = rns.map(rn => `'${rn.replace(/'/g, "\\'")}'`).join(', ');
    const extras = [...(extraPathsByEntity.get(entity) || [])];
    const fullSelectFields = [...spec.selectFields, ...extras];

    const recordSelected = (fieldsList) => {
      const prefix = `${spec.from}.`;
      selectedPathsByEntity.set(
        entity,
        new Set(fieldsList.map(f => (f.startsWith(prefix) ? f.slice(prefix.length) : f)))
      );
    };

    const runSelect = async (fieldsList) => {
      const query = `SELECT ${fieldsList.join(', ')} FROM ${spec.from} WHERE ${spec.resourceNameField} IN (${inList})`;
      const rows = await customer.query(query);
      for (const row of rows || []) {
        const entityObj = row?.[spec.from];
        const rn = entityObj?.resource_name;
        if (rn) {
          recordsByResourceName.set(rn, normalizeRecordEnums(entityObj, spec.enumFields));
        }
      }
      recordSelected(fieldsList);
    };

    try {
      await runSelect(fullSelectFields);
    } catch (error) {
      if (extras.length > 0) {
        // An extra touched field may be write-only or not selectable in GAQL; retry base projection
        try {
          await runSelect(spec.selectFields);
          warnings.push(
            `Extended before-state fields (${extras.join(', ')}) could not be selected for ${entity}; ` +
            `fell back to base projection (unread fields marked unknown).`
          );
          continue;
        } catch (fallbackError) {
          warnings.push(`Before-state lookup failed for ${entity}: ${fallbackError?.message || String(fallbackError)}`);
          continue;
        }
      }
      warnings.push(`Before-state lookup failed for ${entity}: ${error?.message || String(error)}`);
    }
  }

  return { recordsByResourceName, selectedPathsByEntity, warnings };
}

/**
 * Build before -> after diffs for all normalized operations.
 *
 * @param {Object} customer - Resolved Google Ads Customer client
 * @param {Array} normalizedOps
 * @returns {Promise<{ diffs: Array<Object>, beforeRecords: Map<string, Object>, warnings: string[] }>}
 */
export async function buildOperationDiffs(customer, normalizedOps) {
  const { recordsByResourceName, selectedPathsByEntity, warnings } = await fetchBeforeStates(customer, normalizedOps);
  const diffs = [];

  for (let i = 0; i < normalizedOps.length; i++) {
    const op = normalizedOps[i];
    const entity = op.entity;
    const operation = op.operation || 'create';

    if (operation === 'create') {
      const changes = [];
      if (op.resource && typeof op.resource === 'object') {
        for (const [field, val] of Object.entries(op.resource)) {
          if (val === undefined) continue;
          changes.push({
            field,
            before: null,
            after: sanitizeDiffValue(val),
          });
        }
      }
      diffs.push({
        resource_name: op.resource?.resource_name || null,
        diff_status: 'known',
        changes,
      });
      continue;
    }

    const rn = operation === 'remove'
      ? (typeof op.resource === 'string' ? op.resource : op.resource?.resource_name || null)
      : op.resource?.resource_name || null;

    const spec = CORE_DIFF_ENTITIES[entity];
    if (!spec) {
      diffs.push({
        resource_name: rn,
        diff_status: 'unknown',
        diff_reason: `Entity "${entity}" is outside the core before/after diff set.`,
        changes: [],
      });
      continue;
    }

    const beforeRecord = rn ? recordsByResourceName.get(rn) : null;
    if (!beforeRecord) {
      diffs.push({
        resource_name: rn,
        diff_status: 'unknown',
        diff_reason: 'Current resource state not available.',
        changes: [],
      });
      continue;
    }

    if (operation === 'remove') {
      const changes = [];
      for (const field of spec.removeSummaryFields || []) {
        const val = beforeRecord[field];
        if (val !== undefined && val !== null && (!isPlainObject(val) || isNonEmptyObject(val))) {
          changes.push({
            field,
            before: val,
            after: null,
          });
        }
      }
      diffs.push({
        resource_name: rn,
        diff_status: 'known',
        changes,
      });
      continue;
    }

    // operation === 'update'
    const normalizedAfter = normalizeRecordEnums(op.resource || {}, spec.enumFields);
    const updateMaskPaths = new Set(buildUpdateMaskPaths(normalizedAfter, { entity }));
    const selectedRelativePaths = selectedPathsByEntity.get(entity) || new Set();
    const changes = [];
    const unreadFields = [];
    const handledFields = new Set(['resource_name']);

    // Handle oneof groups first so "before" shows the full old setting
    for (const group of spec.oneofGroups || []) {
      const touched = [...group.fields].some(f => normalizedAfter[f] !== undefined);
      if (!touched) continue;

      for (const f of group.fields) {
        handledFields.add(f);
      }

      changes.push({
        field: group.name,
        before: extractOneofBefore(beforeRecord, group),
        after: sanitizeDiffValue(extractOneofAfter(beforeRecord, normalizedAfter, group, updateMaskPaths)),
      });
    }

    for (const [field, afterVal] of Object.entries(normalizedAfter)) {
      if (handledFields.has(field) || afterVal === undefined) continue;

      const unreadLeaves = getUnreadLeafPaths(field, afterVal, beforeRecord, selectedRelativePaths);
      if (unreadLeaves.length > 0) {
        if (beforeRecord[field] === undefined) {
          unreadFields.push(field);
          changes.push({
            field,
            before: 'unknown',
            after: sanitizeDiffValue(afterVal),
          });
        } else {
          unreadFields.push(...unreadLeaves);
          const beforeVal = isPlainObject(beforeRecord[field])
            ? structuredClone(beforeRecord[field])
            : beforeRecord[field];
          if (isPlainObject(beforeVal)) {
            for (const lp of unreadLeaves) {
              const subPath = lp.startsWith(`${field}.`) ? lp.slice(field.length + 1) : null;
              if (subPath) {
                setNestedUnknown(beforeVal, subPath);
              }
            }
          }
          const mergedAfter = isPlainObject(beforeRecord[field]) && isPlainObject(afterVal)
            ? mergeNestedAfterWithBefore(beforeRecord[field], afterVal, updateMaskPaths, field)
            : afterVal;
          changes.push({
            field,
            before: beforeVal,
            after: sanitizeDiffValue(mergedAfter),
          });
        }
        continue;
      }

      const beforeVal = beforeRecord[field] !== undefined ? beforeRecord[field] : null;
      const mergedAfter = isPlainObject(beforeVal) && isPlainObject(afterVal)
        ? mergeNestedAfterWithBefore(beforeVal, afterVal, updateMaskPaths, field)
        : afterVal;

      changes.push({
        field,
        before: beforeVal,
        after: sanitizeDiffValue(mergedAfter),
      });
    }

    if (unreadFields.length > 0) {
      diffs.push({
        resource_name: rn,
        diff_status: 'unknown',
        diff_reason: `Before state was not selectable/read for field(s): ${unreadFields.join(', ')}.`,
        changes,
      });
    } else {
      diffs.push({
        resource_name: rn,
        diff_status: 'known',
        changes,
      });
    }
  }

  return { diffs, beforeRecords: recordsByResourceName, warnings };
}

// Micros fields that represent fractions/rates rather than currency amounts
const NON_MONEY_MICROS_FIELDS = new Set([
  'location_fraction_micros',
  'commission_rate_micros',
]);

export const MICROS_JUMP_WARNING_RATIO = 10;

function isMoneyMicrosFieldName(fieldName) {
  if (typeof fieldName !== 'string') return false;
  const leaf = fieldName.split('.').pop();
  return leaf.endsWith('_micros') && !NON_MONEY_MICROS_FIELDS.has(leaf);
}

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Format a micros integer as a human-readable currency amount with thousands separators
 * and at least 2 decimal places (preserving up to 6 decimals for sub-cent bids).
 */
export function formatMicrosAsCurrency(micros, currency = null) {
  const units = micros / 1_000_000;
  const fixed6 = units.toFixed(6);
  const trimmed = fixed6.replace(/0+$/, '').replace(/\.$/, '');
  const dotIdx = trimmed.indexOf('.');
  let intPart;
  let fracPart;
  if (dotIdx === -1) {
    intPart = trimmed;
    fracPart = '00';
  } else {
    intPart = trimmed.slice(0, dotIdx);
    fracPart = trimmed.slice(dotIdx + 1).padEnd(2, '0');
  }
  const withCommas = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const unitLabel = currency ? ` ${currency}` : ' (account currency)';
  return `${withCommas}.${fracPart}${unitLabel}`;
}

function formatRatioMultiplier(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  if (ratio >= 100) return String(Math.round(ratio));
  if (ratio >= 10) return Number(ratio.toFixed(1)).toString();
  if (ratio >= 1) return Number(ratio.toFixed(2)).toString();
  return Number(ratio.toPrecision(2)).toString();
}

function describeMicrosTransition(beforeNum, afterNum, currency, operation) {
  if (beforeNum === null && afterNum !== null) {
    return formatMicrosAsCurrency(afterNum, currency);
  }
  if (beforeNum !== null && afterNum === null) {
    return operation === 'remove'
      ? `${formatMicrosAsCurrency(beforeNum, currency)} -> removed`
      : `${formatMicrosAsCurrency(beforeNum, currency)} -> unset`;
  }
  if (beforeNum !== null && afterNum !== null) {
    const beforeStr = formatMicrosAsCurrency(beforeNum, currency);
    const afterStr = formatMicrosAsCurrency(afterNum, currency);
    let deltaSuffix = '';
    if (beforeNum > 0 && afterNum > 0 && beforeNum !== afterNum) {
      const ratio = afterNum / beforeNum;
      if (ratio >= 2 || ratio <= 0.5) {
        deltaSuffix = ` (${formatRatioMultiplier(ratio)}x)`;
      } else {
        const pct = Math.round((ratio - 1) * 100);
        deltaSuffix = ` (${pct > 0 ? '+' : ''}${pct}%)`;
      }
    }
    return `${beforeStr} -> ${afterStr}${deltaSuffix}`;
  }
  return null;
}

function collectNestedMoneyMicrosPaths(obj, prefix = '', out = new Map()) {
  if (!isPlainObject(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) {
      collectNestedMoneyMicrosPaths(v, path, out);
    } else if (isMoneyMicrosFieldName(k)) {
      const num = toFiniteNumber(v);
      if (num !== null) out.set(path, num);
    }
  }
  return out;
}

/**
 * Annotate money *_micros changes in operation diffs with factual account-currency display
 * strings (keeping raw micros in before/after) and emit non-blocking factual warnings
 * whenever any money *_micros field jumps >= 10x or drops <= 0.1x.
 *
 * @param {Array<Object>} operationSummaries
 * @param {string|null} currency
 * @returns {string[]} Factual magnitude warnings
 */
export function annotateMicrosDiffs(operationSummaries, currency = null) {
  const warnings = [];

  for (const opSummary of operationSummaries) {
    if (!Array.isArray(opSummary?.changes)) continue;

    for (const change of opSummary.changes) {
      if (isMoneyMicrosFieldName(change.field)) {
        const beforeNum = toFiniteNumber(change.before);
        const afterNum = toFiniteNumber(change.after);
        const display = describeMicrosTransition(beforeNum, afterNum, currency, opSummary.operation);
        if (display) {
          change.display = display;
        }
        if (beforeNum !== null && afterNum !== null && beforeNum > 0 && afterNum > 0) {
          const ratio = afterNum / beforeNum;
          if (ratio >= MICROS_JUMP_WARNING_RATIO) {
            warnings.push(
              `Operation ${opSummary.index} (${opSummary.entity}.${change.field}): ` +
              `${formatRatioMultiplier(ratio)}x increase (${formatMicrosAsCurrency(beforeNum, currency)} -> ${formatMicrosAsCurrency(afterNum, currency)}; ` +
              `raw micros ${beforeNum} -> ${afterNum}). Verify micros units (1 unit = 1,000,000 micros).`
            );
          } else if (ratio <= 1 / MICROS_JUMP_WARNING_RATIO) {
            const dropFactor = formatRatioMultiplier(beforeNum / afterNum);
            warnings.push(
              `Operation ${opSummary.index} (${opSummary.entity}.${change.field}): ` +
              `${dropFactor}x decrease (${formatMicrosAsCurrency(beforeNum, currency)} -> ${formatMicrosAsCurrency(afterNum, currency)}; ` +
              `raw micros ${beforeNum} -> ${afterNum}). Verify micros units (1 unit = 1,000,000 micros).`
            );
          }
        }
        continue;
      }

      // Also annotate money *_micros fields nested inside objects (e.g. bidding_strategy oneof)
      if (isPlainObject(change.before) || isPlainObject(change.after)) {
        const beforeMicros = collectNestedMoneyMicrosPaths(change.before);
        const afterMicros = collectNestedMoneyMicrosPaths(change.after);
        const allPaths = new Set([...beforeMicros.keys(), ...afterMicros.keys()]);
        if (allPaths.size === 0) continue;

        const parts = [];
        for (const path of allPaths) {
          const bNum = beforeMicros.has(path) ? beforeMicros.get(path) : null;
          const aNum = afterMicros.has(path) ? afterMicros.get(path) : null;
          const desc = describeMicrosTransition(bNum, aNum, currency, opSummary.operation);
          if (desc) {
            parts.push(`${path}: ${desc}`);
          }
          if (bNum !== null && aNum !== null && bNum > 0 && aNum > 0) {
            const ratio = aNum / bNum;
            if (ratio >= MICROS_JUMP_WARNING_RATIO) {
              warnings.push(
                `Operation ${opSummary.index} (${opSummary.entity}.${path}): ` +
                `${formatRatioMultiplier(ratio)}x increase (${formatMicrosAsCurrency(bNum, currency)} -> ${formatMicrosAsCurrency(aNum, currency)}; ` +
                `raw micros ${bNum} -> ${aNum}). Verify micros units (1 unit = 1,000,000 micros).`
              );
            } else if (ratio <= 1 / MICROS_JUMP_WARNING_RATIO) {
              const dropFactor = formatRatioMultiplier(bNum / aNum);
              warnings.push(
                `Operation ${opSummary.index} (${opSummary.entity}.${path}): ` +
                `${dropFactor}x decrease (${formatMicrosAsCurrency(bNum, currency)} -> ${formatMicrosAsCurrency(aNum, currency)}; ` +
                `raw micros ${bNum} -> ${aNum}). Verify micros units (1 unit = 1,000,000 micros).`
              );
            }
          }
        }
        if (parts.length > 0) {
          change.display = parts.join('; ');
        }
      }
    }
  }

  return warnings;
}
