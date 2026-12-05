/**
 * Fixed reversibility classification table for Google Ads mutation operations.
 *
 * Levels:
 *   - 'reversible': can be reverted cleanly with no structural side effect
 *   - 'reversible_with_cost': can be reverted, with an operational cost (reason provided)
 *   - 'irreversible': permanent in Google Ads (reason provided)
 *   - 'unknown': entity/operation not classified in the fixed table
 */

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

const SEVERITY_ORDER = {
  reversible: 0,
  unknown: 1,
  reversible_with_cost: 2,
  irreversible: 3,
};

function isRemovedStatus(resource) {
  if (!resource || typeof resource !== 'object') return false;
  const s = resource.status;
  if (typeof s === 'string') return s.toUpperCase() === 'REMOVED';
  return s === 4; // REMOVED enum value across CampaignStatus / AdGroupStatus / AdGroupAdStatus / etc.
}

function touchedFields(resource) {
  if (!resource || typeof resource !== 'object') return [];
  return Object.keys(resource).filter(k => k !== 'resource_name' && resource[k] !== undefined);
}

/**
 * Fixed classification rules keyed by entity type.
 * Each handler returns { level, reason }.
 */
export const REVERSIBILITY_TABLE = {
  campaign(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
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
    if (fields.some(f => BIDDING_STRATEGY_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing campaign bidding strategy or targets restarts the Smart Bidding learning period.',
      };
    }
    if (fields.includes('campaign_budget')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Reassigning a campaign budget can trigger pacing and Smart Bidding recalibration.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_budget(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'irreversible',
        reason: 'Removed campaign budgets cannot be restored.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    const fields = touchedFields(resource);
    if (fields.includes('amount_micros') || fields.includes('delivery_method')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Budget changes can be reverted, but significant budget shifts may trigger Smart Bidding learning and pacing recalibration.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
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
    if (fields.includes('target_cpa_micros') || fields.includes('target_roas')) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing ad group Smart Bidding targets may trigger a bidding learning period.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group_criterion(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a removed keyword or criterion gets a new criterion ID and loses historical Quality Score and performance linkage.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  campaign_criterion(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Re-adding a removed campaign criterion gets a new criterion ID.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  ad_group_ad(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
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
    return { level: 'reversible', reason: null };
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
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'irreversible',
        reason: 'Removed portfolio bidding strategies cannot be restored.',
      };
    }
    if (operation === 'create') {
      return { level: 'reversible', reason: null };
    }
    const fields = touchedFields(resource);
    if (fields.some(f => PORTFOLIO_SCHEME_FIELDS.has(f))) {
      return {
        level: 'reversible_with_cost',
        reason: 'Changing portfolio bidding targets restarts Smart Bidding learning across all linked campaigns.',
      };
    }
    return { level: 'reversible', reason: null };
  },

  shared_set(operation, resource) {
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'irreversible',
        reason: 'Removed shared sets cannot be restored; recreating gets a new shared set ID that must be re-linked to campaigns.',
      };
    }
    return { level: 'reversible', reason: null };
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
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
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
    if (fields.includes('final_urls') || fields.includes('path1') || fields.includes('path2')) {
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
    if (operation === 'remove' || (operation === 'update' && isRemovedStatus(resource))) {
      return {
        level: 'irreversible',
        reason: 'Removed conversion actions cannot be restored and stop attributing conversions to Smart Bidding.',
      };
    }
    if (operation === 'create') {
      return {
        level: 'reversible_with_cost',
        reason: 'Conversion action records persist in account history even if paused or removed.',
      };
    }
    const fields = touchedFields(resource);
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
 * @returns {{ level: 'reversible'|'reversible_with_cost'|'irreversible'|'unknown', reason: string|null }}
 */
export function classifyOperationReversibility(normalizedOp) {
  const handler = REVERSIBILITY_TABLE[normalizedOp?.entity];
  if (!handler) {
    return {
      level: 'unknown',
      reason: `Entity "${normalizedOp?.entity}" is not in the fixed reversibility table.`,
    };
  }
  return handler(normalizedOp.operation || 'create', normalizedOp.resource);
}

/**
 * Return the highest-risk reversibility level across a list of classifications.
 * Order: irreversible > reversible_with_cost > unknown > reversible.
 * @param {Array<{ level: string }>} items
 * @returns {'reversible'|'reversible_with_cost'|'irreversible'|'unknown'}
 */
export function summarizeWorstReversibility(items) {
  let worst = 'reversible';
  for (const item of items) {
    const lvl = item?.level || 'unknown';
    if ((SEVERITY_ORDER[lvl] ?? 1) > (SEVERITY_ORDER[worst] ?? 0)) {
      worst = lvl;
    }
  }
  return worst;
}
