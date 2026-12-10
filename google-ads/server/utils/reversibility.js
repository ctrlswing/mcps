/**
 * Fixed reversibility classification table for Google Ads mutation operations.
 *
 * Levels:
 *   - 'reversible': can be reverted cleanly with no structural side effect
 *   - 'reversible_with_cost': can be reverted, with an operational cost (reason provided)
 *   - 'irreversible': permanent in Google Ads (reason provided)
 *   - 'unknown': entity/operation/field not classified in the fixed table
 */

import { enums } from 'google-ads-api';
import { CAMPAIGN_BIDDING_STRATEGIES } from './operation-transform.js';

const BIDDING_STRATEGY_FIELDS = new Set(CAMPAIGN_BIDDING_STRATEGIES);
const PORTFOLIO_SCHEME_FIELDS = new Set([
  'enhanced_cpc',
  'maximize_conversions',
  'maximize_conversion_value',
  'target_cpa',
  'target_roas',
  'target_spend',
  'target_impression_share',
]);
const CONVERSION_SIGNAL_FIELDS = new Set([
  'status',
  'primary_for_goal',
  'include_in_conversions_metric',
  'value_settings',
  'counting_type',
  'attribution_model_settings',
  'click_through_lookback_window_days',
  'view_through_lookback_window_days',
]);

// Explicit safe-reversible update field allowlists per entity.
// Any update touching a field outside the entity's classified rules returns 'unknown'
// rather than assuming reversibility (prevents mislabeling one-way transitions).
const CAMPAIGN_SAFE_UPDATE_FIELDS = new Set([
  'name',
  'status',
  'start_date_time',
  'end_date_time',
  'tracking_url_template',
  'final_url_suffix',
  'url_custom_parameters',
  'labels',
]);
const CAMPAIGN_COST_UPDATE_FIELDS = new Set([
  'network_settings',
  'geo_target_type_setting',
  'url_expansion_opt_out',
  'brand_guidelines_enabled',
]);
const BUDGET_SAFE_UPDATE_FIELDS = new Set(['name', 'status']);
const BUDGET_COST_UPDATE_FIELDS = new Set(['amount_micros', 'delivery_method', 'total_amount_micros']);
const AD_GROUP_SAFE_UPDATE_FIELDS = new Set([
  'name',
  'status',
  'cpc_bid_micros',
  'cpm_bid_micros',
  'cpv_bid_micros',
  'ad_rotation_mode',
  'tracking_url_template',
  'final_url_suffix',
  'url_custom_parameters',
]);
const AD_GROUP_CRITERION_SAFE_UPDATE_FIELDS = new Set([
  'status',
  'cpc_bid_micros',
  'cpm_bid_micros',
  'cpv_bid_micros',
  'bid_modifier',
  'final_urls',
  'final_mobile_urls',
  'tracking_url_template',
  'final_url_suffix',
  'url_custom_parameters',
]);
const CAMPAIGN_CRITERION_SAFE_UPDATE_FIELDS = new Set(['status', 'bid_modifier']);
const AD_GROUP_AD_SAFE_UPDATE_FIELDS = new Set(['status']);
const BIDDING_STRATEGY_SAFE_UPDATE_FIELDS = new Set(['name', 'status']);
const SHARED_SET_SAFE_UPDATE_FIELDS = new Set(['name', 'status']);
const ASSET_GROUP_SAFE_UPDATE_FIELDS = new Set(['name', 'status']);
const ASSET_GROUP_COST_UPDATE_FIELDS = new Set(['final_urls', 'final_mobile_urls', 'path1', 'path2']);
const CONVERSION_ACTION_SAFE_UPDATE_FIELDS = new Set(['name', 'category']);

// Map campaign bidding_strategy_type enum names -> campaign oneof field names
const BIDDING_TYPE_TO_CAMPAIGN_FIELD = {
  MANUAL_CPC: 'manual_cpc',
  MANUAL_CPM: 'manual_cpm',
  MANUAL_CPV: 'manual_cpv',
  MANUAL_CPA: 'manual_cpa',
  MAXIMIZE_CONVERSIONS: 'maximize_conversions',
  MAXIMIZE_CONVERSION_VALUE: 'maximize_conversion_value',
  TARGET_CPA: 'target_cpa',
  TARGET_ROAS: 'target_roas',
  TARGET_SPEND: 'target_spend',
  TARGET_IMPRESSION_SHARE: 'target_impression_share',
  PERCENT_CPC: 'percent_cpc',
  COMMISSION: 'commission',
  TARGET_CPM: 'target_cpm',
  FIXED_CPM: 'fixed_cpm',
  TARGET_CPV: 'target_cpv',
  TARGET_CPC: 'target_cpc',
};

const SEVERITY_ORDER = {
  reversible: 0,
  reversible_with_cost: 1,
  unknown: 2,
  irreversible: 3,
};

/**
 * Normalize an entity's status field using its exact v26 Google Ads enum.
 * E.g. ConversionActionStatus.REMOVED is 3 (4 is HIDDEN); BudgetStatus.REMOVED is 3;
 * SharedSetStatus.REMOVED is 3; CampaignStatus.REMOVED is 4.
 */
function normalizeEntityStatus(resource, enumName) {
  if (!resource || typeof resource !== 'object') return null;
  const raw = resource.status;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') return raw.trim().toUpperCase();
  if (typeof raw === 'number' && enumName && enums[enumName]?.[raw] !== undefined) {
    return enums[enumName][raw];
  }
  return null;
}

function isRemovedStatus(resource, enumName) {
  return normalizeEntityStatus(resource, enumName) === 'REMOVED';
}

function touchedFields(resource) {
  if (!resource || typeof resource !== 'object') return [];
  return Object.keys(resource).filter(k => k !== 'resource_name' && resource[k] !== undefined);
}

function findUnknownFields(fields, ...knownSets) {
  return fields.filter(f => !knownSets.some(set => set.has(f)));
}

function classifyUnknownFields(fields, entityName, ...knownSets) {
  const unknownFields = findUnknownFields(fields, ...knownSets);
  if (unknownFields.length > 0) {
    return {
      level: 'unknown',
      reason: `Unclassified update field(s) on ${entityName}: ${unknownFields.join(', ')}.`,
    };
  }
  return null;
}

function classifyRemainingFields(fields, safeSet, entityName) {
  return classifyUnknownFields(fields, entityName, safeSet) || { level: 'reversible', reason: null };
}

/**
 * Determine whether a campaign bidding update stays on the same bidding strategy branch
 * (target/limit tweak) vs switching strategy types (structural learning reset).
 */
function isSameCampaignBiddingBranch(touchedBiddingFields, beforeRecord) {
  if (!beforeRecord || touchedBiddingFields.length !== 1) return false;
  const field = touchedBiddingFields[0];
  if (field === 'bidding_strategy') {
    // Reassigning a portfolio bidding strategy reference is a strategy switch, not a target tweak
    return false;
  }
  const currentType = typeof beforeRecord.bidding_strategy_type === 'string'
    ? beforeRecord.bidding_strategy_type.toUpperCase()
    : (typeof beforeRecord.bidding_strategy_type === 'number'
      ? enums.BiddingStrategyType?.[beforeRecord.bidding_strategy_type]
      : null);
  if (!currentType) return false;
  return BIDDING_TYPE_TO_CAMPAIGN_FIELD[currentType] === field;
}

/**
 * Fixed classification rules keyed by entity type.
 * Each handler returns { level, reason }.
 */
export const REVERSIBILITY_TABLE = {
  campaign(operation, resource, beforeRecord) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'CampaignStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed campaigns cannot be re-enabled; recreating creates a new campaign ID without serving history.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'New campaigns can be paused or removed, but removal is permanent and leaves a removed campaign record.',
      };
    }
    const fields = touchedFields(resource);
    const unknown = classifyUnknownFields(
      fields,
      'campaign',
      CAMPAIGN_SAFE_UPDATE_FIELDS,
      CAMPAIGN_COST_UPDATE_FIELDS,
      BIDDING_STRATEGY_FIELDS,
      new Set(['campaign_budget'])
    );
    if (unknown) return unknown;

    const touchedBidding = fields.filter(f => BIDDING_STRATEGY_FIELDS.has(f));
    if (touchedBidding.length > 0) {
      if (isSameCampaignBiddingBranch(touchedBidding, beforeRecord)) {
        return {
          level: 'reversible_with_cost',
          reason:
            'Adjusting campaign bidding targets or limits can be reverted; large changes may affect pacing and trigger recalibration ' +
            '(unlike switching strategy types, minor target adjustments typically do not restart the full Smart Bidding learning period).',
        };
      }
      return {
        level: 'reversible_with_cost',
        reason:
          'Switching campaign bidding strategy type restarts the Smart Bidding learning period; ' +
          'adjusting targets on an existing strategy can still affect pacing and bidding recalibration.',
      };
    }
    if (fields.includes('campaign_budget')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Reassigning a campaign budget can trigger pacing and Smart Bidding recalibration.',
      };
    }
    if (fields.some(f => CAMPAIGN_COST_UPDATE_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing campaign network, targeting, or expansion settings can alter traffic mix and bidding calibration.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_budget(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'BudgetStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed campaign budgets cannot be restored.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    const fields = touchedFields(resource);
    // Google Ads campaign_budget.proto: a non-shared budget can become explicitly_shared=true,
    // but a shared campaign budget can NEVER become non-shared.
    if (resource?.explicitly_shared === true) {
      return {
        level: 'irreversible',
        reason: 'Converting a campaign budget to explicitly_shared=true is permanent; a shared campaign budget can never become non-shared.',
      };
    }
    const unknown = classifyUnknownFields(
      fields,
      'campaign_budget',
      BUDGET_SAFE_UPDATE_FIELDS,
      BUDGET_COST_UPDATE_FIELDS
    );
    if (unknown) return unknown;

    if (fields.some(f => BUDGET_COST_UPDATE_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Budget changes can be reverted, but spend accrued while active cannot be recovered and large shifts may trigger Smart Bidding recalibration and pacing changes.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'AdGroupStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed ad groups cannot be re-enabled; recreating creates a new ad group ID without historical performance linkage.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'New ad groups can be paused or removed, but removal is permanent and leaves a removed record.',
      };
    }
    const fields = touchedFields(resource);
    const unknown = classifyUnknownFields(
      fields,
      'ad_group',
      AD_GROUP_SAFE_UPDATE_FIELDS,
      new Set(['target_cpa_micros', 'target_roas'])
    );
    if (unknown) return unknown;

    if (fields.includes('target_cpa_micros') || fields.includes('target_roas')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Adjusting ad group Smart Bidding targets can be reverted, though large shifts may affect pacing and bidding recalibration.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group_criterion(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'AdGroupCriterionStatus'))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a removed keyword or criterion gets a new criterion ID and loses historical Quality Score and performance linkage.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    return classifyRemainingFields(touchedFields(resource), AD_GROUP_CRITERION_SAFE_UPDATE_FIELDS, 'ad_group_criterion');
  },

  campaign_criterion(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'CampaignCriterionStatus'))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a removed campaign criterion gets a new criterion ID.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    return classifyRemainingFields(touchedFields(resource), CAMPAIGN_CRITERION_SAFE_UPDATE_FIELDS, 'campaign_criterion');
  },

  ad_group_ad(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'AdGroupAdStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed ads cannot be re-enabled; recreating gets a new ad ID and restarts policy review and ad learning.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'New ads undergo policy review and can only be paused or permanently removed.',
      };
    }
    return classifyRemainingFields(touchedFields(resource), AD_GROUP_AD_SAFE_UPDATE_FIELDS, 'ad_group_ad');
  },

  ad(operation) {
    if (operation === 'remove') {
      return {
        level: 'irreversible',
        reason: 'Removed ads cannot be restored.',
      };
    }
    return {
      level: 'reversible_with_cost',
      reason: 'Editing ad copy or URLs resets ad asset combination learning and triggers a new policy review.',
    };
  },

  bidding_strategy(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'BiddingStrategyStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed portfolio bidding strategies cannot be restored.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    const fields = touchedFields(resource);
    const unknown = classifyUnknownFields(
      fields,
      'bidding_strategy',
      BIDDING_STRATEGY_SAFE_UPDATE_FIELDS,
      PORTFOLIO_SCHEME_FIELDS,
      new Set(['aligned_campaign_budget_id'])
    );
    if (unknown) return unknown;

    if (fields.some(f => PORTFOLIO_SCHEME_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason:
          'Adjusting portfolio bidding targets or bid limits affects all linked campaigns; large shifts can trigger pacing and ' +
          'Smart Bidding recalibration (small target adjustments typically do not trigger a full learning reset).',
      };
    }
    if (fields.includes('aligned_campaign_budget_id')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Aligning a portfolio bidding strategy with a shared campaign budget constrains future campaign assignments.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  shared_set(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'SharedSetStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed shared sets cannot be restored; recreating gets a new shared set ID that must be re-linked to campaigns.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    return classifyRemainingFields(touchedFields(resource), SHARED_SET_SAFE_UPDATE_FIELDS, 'shared_set');
  },

  shared_criterion(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a shared criterion creates a new criterion ID.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_shared_set(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Unlinking a shared set from a campaign can be re-added, creating a new link resource.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  asset_group(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource, 'AssetGroupStatus'))) {
      return {
        level: 'irreversible',
        reason: 'Removed Performance Max asset groups cannot be re-enabled; recreating restarts PMax asset group learning.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'New asset groups can be paused or permanently removed.',
      };
    }
    const fields = touchedFields(resource);
    const unknown = classifyUnknownFields(
      fields,
      'asset_group',
      ASSET_GROUP_SAFE_UPDATE_FIELDS,
      ASSET_GROUP_COST_UPDATE_FIELDS
    );
    if (unknown) return unknown;

    if (fields.some(f => ASSET_GROUP_COST_UPDATE_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing asset group URLs triggers ad re-review and may affect Performance Max learning.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  asset(operation) {
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'Assets cannot be deleted via the API once created (they can only be unlinked).',
      };
    }
    if (operation === 'remove') {
      return {
        level: 'irreversible',
        reason: 'Removed assets cannot be restored.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  asset_group_asset(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Unlinking an asset from an asset group can be re-linked, but may reset asset performance learning.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_asset(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Unlinking a campaign asset can be re-linked, but may reset asset performance data.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group_asset(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Unlinking an ad group asset can be re-linked, but may reset asset performance data.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  customer_asset(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Unlinking a customer-level asset affects all eligible campaigns until re-linked.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  conversion_action(operation, resource) {
    const status = normalizeEntityStatus(resource, 'ConversionActionStatus');
    // ConversionActionStatus: ENABLED=2, REMOVED=3, HIDDEN=4.
    // Per Google Ads docs, removed/hidden conversion actions CAN be re-enabled,
    // but conversions are not accrued while disabled and cannot be retroactively recovered.
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason:
          'Removed or hidden conversion actions can be re-enabled later, but conversions are not recorded while disabled ' +
          'and cannot be retroactively recovered for Smart Bidding.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'Conversion action records persist in account history even if removed or hidden.',
      };
    }
    const fields = touchedFields(resource);
    const unknown = classifyUnknownFields(
      fields,
      'conversion_action',
      CONVERSION_ACTION_SAFE_UPDATE_FIELDS,
      CONVERSION_SIGNAL_FIELDS
    );
    if (unknown) return unknown;

    if (status === 'REMOVED' || status === 'HIDDEN') {
      return {
        level: 'reversible_with_cost',
        reason:
          'Removed or hidden conversion actions can be re-enabled later, but conversions are not recorded while disabled ' +
          'and cannot be retroactively recovered for Smart Bidding.',
      };
    }
    if (fields.some(f => CONVERSION_SIGNAL_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing conversion tracking or primary-goal settings alters Smart Bidding signals and cannot retroactively recompute past conversions.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  label(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Removing a label detaches it from all labeled entities; recreating gets a new label ID.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_label: () => ({ level: 'reversible', reason: null }),
  ad_group_label: () => ({ level: 'reversible', reason: null }),
  ad_group_ad_label: () => ({ level: 'reversible', reason: null }),
  ad_group_criterion_label: () => ({ level: 'reversible', reason: null }),
  customer_label: () => ({ level: 'reversible', reason: null }),

  customer_negative_criterion(operation) {
    if (operation === 'remove') {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a customer negative criterion creates a new criterion ID.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  customer() {
    return {
      level: 'reversible_with_cost',
      reason: 'Account-level customer settings affect all campaigns in the account.',
    };
  },
};

/**
 * Classify reversibility for a single normalized operation.
 * @param {{ entity: string, operation: string, resource: any }} normalizedOp
 * @param {Object|null} [beforeRecord] - Optional before-state record for finer distinction (e.g. same-branch target tweak vs strategy switch)
 * @returns {{ level: 'reversible'|'reversible_with_cost'|'irreversible'|'unknown', reason: string|null }}
 */
export function classifyOperationReversibility(normalizedOp, beforeRecord = null) {
  const handler = REVERSIBILITY_TABLE[normalizedOp?.entity];
  if (!handler) {
    return {
      level: 'unknown',
      reason: `Entity "${normalizedOp?.entity}" is not in the fixed reversibility table.`,
    };
  }
  return handler(normalizedOp.operation || 'create', normalizedOp.resource, beforeRecord);
}

/**
 * Return the highest-risk reversibility level across a list of classifications.
 * Order: irreversible > unknown > reversible_with_cost > reversible.
 * Unclassified ("unknown") operations rank above reversible_with_cost because they have
 * not been verified reversible and may be permanent.
 * @param {Array<{ level: string }>} items
 * @returns {'reversible'|'reversible_with_cost'|'irreversible'|'unknown'}
 */
export function summarizeWorstReversibility(items) {
  let worst = 'reversible';
  for (const item of items) {
    const lvl = item?.level || 'unknown';
    if ((SEVERITY_ORDER[lvl] ?? 2) > (SEVERITY_ORDER[worst] ?? 0)) {
      worst = lvl;
    }
  }
  return worst;
}

/**
 * Count operations by reversibility level across a proposal batch.
 * @param {Array<{ level: string }>} items
 * @returns {{ reversible: number, reversible_with_cost: number, irreversible: number, unknown: number }}
 */
export function countReversibilityLevels(items) {
  const counts = {
    reversible: 0,
    reversible_with_cost: 0,
    irreversible: 0,
    unknown: 0,
  };
  for (const item of items) {
    const lvl = item?.level || 'unknown';
    if (Object.prototype.hasOwnProperty.call(counts, lvl)) {
      counts[lvl]++;
    } else {
      counts.unknown++;
    }
  }
  return counts;
}
