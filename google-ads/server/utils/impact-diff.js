/**
 * Before -> after diff engine for propose_changes.
 *
 * Supports a documented core set of 12 common Google Ads entity types.
 * Entities outside this set are explicitly marked diff_status: 'unknown' on update/remove.
 * Oneof field groups (e.g. campaign bidding strategy, portfolio bidding scheme, criterion payload)
 * are read in full so "before" displays the complete old setting even when switching to a
 * different oneof branch.
 */

import { enums } from 'google-ads-api';
import { CAMPAIGN_BIDDING_STRATEGIES } from './operation-transform.js';

const SAFE_RESOURCE_NAME_RE = /^customers\/\d+\/[A-Za-z0-9_]+\/[A-Za-z0-9_~-]+$/;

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
 * Every GAQL field listed here was verified against google-ads-api v26 schema.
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
      'campaign.manual_cpc.enhanced_cpc_enabled',
      'campaign.maximize_conversions.target_cpa_micros',
      'campaign.maximize_conversion_value.target_roas',
      'campaign.target_cpa.target_cpa_micros',
      'campaign.target_cpa.cpc_bid_ceiling_micros',
      'campaign.target_cpa.cpc_bid_floor_micros',
      'campaign.target_roas.target_roas',
      'campaign.target_roas.cpc_bid_ceiling_micros',
      'campaign.target_roas.cpc_bid_floor_micros',
      'campaign.target_spend.target_spend_micros',
      'campaign.target_spend.cpc_bid_ceiling_micros',
      'campaign.target_impression_share.location',
      'campaign.target_impression_share.location_fraction_micros',
      'campaign.target_impression_share.cpc_bid_ceiling_micros',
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
      'ad_group_criterion.final_urls',
    ],
    enumFields: {
      status: 'AdGroupCriterionStatus',
      type: 'CriterionType',
      'keyword.match_type': 'KeywordMatchType',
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
    ],
    enumFields: {
      status: 'CampaignCriterionStatus',
      type: 'CriterionType',
      'keyword.match_type': 'KeywordMatchType',
    },
    removeSummaryFields: ['campaign', 'status', 'negative', 'type', 'keyword', 'location', 'bid_modifier'],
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
      'bidding_strategy.target_cpa.target_cpa_micros',
      'bidding_strategy.target_roas.target_roas',
      'bidding_strategy.maximize_conversions.target_cpa_micros',
      'bidding_strategy.maximize_conversion_value.target_roas',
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
      'conversion_action.value_settings.default_value',
      'conversion_action.value_settings.always_use_default_value',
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
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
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
 * Extract proposed setting of a oneof group from an update resource payload.
 */
function extractOneofAfter(afterResource, group) {
  const snapshot = {};
  for (const fieldName of group.fields) {
    if (afterResource[fieldName] !== undefined) {
      snapshot[fieldName] = afterResource[fieldName];
    }
  }
  return snapshot;
}

/**
 * Batch-fetch current entity rows for all update/remove operations targeting core entities.
 * Never throws: failures are recorded per entity type so proposals still succeed with 'unknown'.
 *
 * @param {Object} customer - Resolved Google Ads Customer client
 * @param {Array} normalizedOps
 * @returns {Promise<{ recordsByResourceName: Map<string, Object>, warnings: string[] }>}
 */
async function fetchBeforeStates(customer, normalizedOps) {
  const resourceNamesByEntity = new Map();

  for (const op of normalizedOps) {
    if (op.operation !== 'update' && op.operation !== 'remove') continue;
    if (!CORE_DIFF_ENTITIES[op.entity]) continue;

    const rn = op.operation === 'remove'
      ? (typeof op.resource === 'string' ? op.resource : op.resource?.resource_name)
      : op.resource?.resource_name;

    if (typeof rn !== 'string' || !SAFE_RESOURCE_NAME_RE.test(rn)) continue;

    if (!resourceNamesByEntity.has(op.entity)) {
      resourceNamesByEntity.set(op.entity, new Set());
    }
    resourceNamesByEntity.get(op.entity).add(rn);
  }

  const recordsByResourceName = new Map();
  const warnings = [];

  for (const [entity, rnSet] of resourceNamesByEntity.entries()) {
    const spec = CORE_DIFF_ENTITIES[entity];
    const rns = [...rnSet];
    const inList = rns.map(rn => `'${rn.replace(/'/g, "\\'")}'`).join(', ');
    const query = `SELECT ${spec.selectFields.join(', ')} FROM ${spec.from} WHERE ${spec.resourceNameField} IN (${inList})`;

    try {
      const rows = await customer.query(query);
      for (const row of rows || []) {
        const entityObj = row?.[spec.from];
        const rn = entityObj?.resource_name;
        if (rn) {
          recordsByResourceName.set(rn, normalizeRecordEnums(entityObj, spec.enumFields));
        }
      }
    } catch (error) {
      warnings.push(`Before-state lookup failed for ${entity}: ${error?.message || String(error)}`);
    }
  }

  return { recordsByResourceName, warnings };
}

/**
 * Build before -> after diffs for all normalized operations.
 *
 * @param {Object} customer - Resolved Google Ads Customer client
 * @param {Array} normalizedOps
 * @returns {Promise<{ diffs: Array<Object>, beforeRecords: Map<string, Object>, warnings: string[] }>}
 */
export async function buildOperationDiffs(customer, normalizedOps) {
  const { recordsByResourceName, warnings } = await fetchBeforeStates(customer, normalizedOps);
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
        if (beforeRecord[field] !== undefined && beforeRecord[field] !== null) {
          changes.push({
            field,
            before: beforeRecord[field],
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
    const changes = [];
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
        after: sanitizeDiffValue(extractOneofAfter(normalizedAfter, group)),
      });
    }

    for (const [field, afterVal] of Object.entries(normalizedAfter)) {
      if (handledFields.has(field) || afterVal === undefined) continue;
      const beforeVal = beforeRecord[field] !== undefined ? beforeRecord[field] : null;
      changes.push({
        field,
        before: beforeVal,
        after: sanitizeDiffValue(afterVal),
      });
    }

    diffs.push({
      resource_name: rn,
      diff_status: 'known',
      changes,
    });
  }

  return { diffs, beforeRecords: recordsByResourceName, warnings };
}
