/**
 * Phase 5 summary lookups for propose_changes:
 *   1. Shared impact: how many campaigns are affected and which, for shared budgets,
 *      portfolio bidding strategies, shared negative lists (via campaign_shared_set),
 *      shared assets (campaign/ad_group/asset_group/customer_asset), shared asset sets
 *      (campaign/ad_group/customer_asset_set), conversion actions (explicitly labeled as
 *      account-wide upper bound), and account-level changes.
 *   2. Trailing 30-day spend in the account currency (currency_code cached per credential+customer):
 *      - Strictly NO campaign/entity status filter so paused/removed items still show 30-day spend.
 *      - Removed *relationships* (e.g. campaign_shared_set.status = REMOVED) are excluded from
 *        current shared-impact users and spend, while paused/removed *campaigns* with active links
 *        still contribute their 30-day spend.
 *      - Proposal-level total aggregates the non-overlapping scope union (ancestors subsume
 *        descendants) and omits the combined total if unresolvable overlap prevents an accurate sum.
 *      - Missing ad_group_criterion before-state reports "not_available" instead of guessing keyword_view.
 *      - Per-entity detail is capped, with remaining entities summarized in other_entities.
 *   3. Any lookup failure degrades gracefully to "not_available" without failing the proposal.
 */

import { enums } from 'google-ads-api';
import { redactSecrets } from './response-format.js';
import { hasTemporaryResourceId } from './operation-transform.js';

export const MAX_SHARED_CAMPAIGNS_DETAIL = 10;
export const MAX_SPEND_ENTITIES_DETAIL = 10;
export const CURRENCY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (account currency is immutable)

const SAFE_RN_RE = /^customers\/\d+\/[A-Za-z0-9_]+\/[A-Za-z0-9_~-]+$/;

const ACCOUNT_LEVEL_ENTITIES = new Set([
  'customer',
  'customer_negative_criterion',
  'customer_asset',
  'customer_asset_set',
  'customer_conversion_goal',
  'customer_customizer',
]);

// Organizational metadata entities that never directly accrue ad spend
const NON_SPEND_ENTITIES = new Set([
  'label',
  'campaign_label',
  'ad_group_label',
  'ad_group_ad_label',
  'ad_group_criterion_label',
  'customer_label',
]);

// Credential-keyed per-customer currency cache: `${credentialKey}:${customerId}` -> { currency, fetchedAt }
const currencyCache = new Map();

/**
 * Clear the currency cache (all entries or for a specific credentialKey).
 * @param {string} [credentialKey]
 */
export function clearImpactLookupCache(credentialKey) {
  if (!credentialKey) {
    currencyCache.clear();
    return;
  }
  const prefix = `${credentialKey}:`;
  for (const key of currencyCache.keys()) {
    if (key.startsWith(prefix)) {
      currencyCache.delete(key);
    }
  }
}

function normalizeStatus(raw, enumName) {
  if (typeof raw === 'number' && enums[enumName]?.[raw] !== undefined) {
    return enums[enumName][raw];
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim().toUpperCase();
  }
  return 'UNKNOWN';
}

function isSafeRn(rn) {
  return typeof rn === 'string' && SAFE_RN_RE.test(rn) && !hasTemporaryResourceId(rn);
}

function quoteInList(rns) {
  return rns.map(rn => `'${rn.replace(/'/g, "\\'")}'`).join(', ');
}

function microsToCurrencyAmount(micros) {
  return Math.round((Number(micros || 0) / 1_000_000) * 100) / 100;
}

function getOpResourceName(op) {
  if (op.operation === 'remove') {
    return typeof op.resource === 'string' ? op.resource : op.resource?.resource_name || null;
  }
  return op.resource?.resource_name || null;
}

/**
 * Parse a parent resource name from a composite child resource name when possible.
 * E.g. customers/123/sharedCriteria/456~789 -> customers/123/sharedSets/456
 */
function parseParentFromComposite(rn, childSegment, parentSegment) {
  if (typeof rn !== 'string') return null;
  const parts = rn.split('/');
  if (parts.length !== 4 || parts[0] !== 'customers' || parts[2] !== childSegment) return null;
  const [parentId] = parts[3].split('~');
  if (!parentId || !/^\d+$/.test(parentId)) return null;
  return `customers/${parts[1]}/${parentSegment}/${parentId}`;
}

/**
 * Peek the cached account currency_code without issuing any API call.
 * @param {{ credentialKey?: string, customerId: string }} options
 * @returns {string|null}
 */
export function getCachedAccountCurrencyCode({ credentialKey = 'default', customerId }) {
  const key = `${credentialKey}:${customerId}`;
  const cached = currencyCache.get(key);
  if (cached && (Date.now() - cached.fetchedAt) < CURRENCY_CACHE_TTL_MS) {
    return cached.currency;
  }
  return null;
}

/**
 * Fetch and cache account currency_code per (credentialKey, customerId).
 * Returns null on failure (never throws).
 */
export async function getAccountCurrencyCode(customer, { credentialKey = 'default', customerId }) {
  const key = `${credentialKey}:${customerId}`;
  const now = Date.now();
  const cached = currencyCache.get(key);
  if (cached && (now - cached.fetchedAt) < CURRENCY_CACHE_TTL_MS) {
    return { currency: cached.currency, cached: true };
  }

  try {
    const rows = await customer.query('SELECT customer.currency_code FROM customer LIMIT 1');
    const code = rows?.[0]?.customer?.currency_code;
    if (typeof code === 'string' && code.trim()) {
      const normalized = code.trim().toUpperCase();
      currencyCache.set(key, { currency: normalized, fetchedAt: Date.now() });
      return { currency: normalized, cached: false };
    }
    return { currency: null, cached: false, error: 'Currency code missing from customer query' };
  } catch (error) {
    return { currency: null, cached: false, error: redactSecrets(error?.message || String(error)) };
  }
}

function formatCampaignList(campaignsMap, maxDetail = MAX_SHARED_CAMPAIGNS_DETAIL) {
  const list = [...campaignsMap.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const capped = list.slice(0, maxDetail);
  const moreCount = Math.max(0, list.length - capped.length);
  return {
    affected_campaign_count: list.length,
    campaigns: capped,
    ...(moreCount > 0 ? { more_campaigns_count: moreCount } : {}),
  };
}

function extractCampaignSummary(row) {
  const c = row?.campaign;
  if (!c?.resource_name) return null;
  return {
    resource_name: c.resource_name,
    id: String(c.id ?? c.resource_name.split('/').pop()),
    name: c.name || '',
    status: normalizeStatus(c.status, 'CampaignStatus'),
  };
}

function addCost(map, key, deltaMicros, meta = {}) {
  const prev = map.get(key) || { cost_micros: 0, ...meta };
  prev.cost_micros += Number(deltaMicros || 0);
  if (!prev.name && meta.name) prev.name = meta.name;
  if (!prev.entity && meta.entity) prev.entity = meta.entity;
  if (!prev.campaignRn && meta.campaignRn) prev.campaignRn = meta.campaignRn;
  if (!prev.adGroupRn && meta.adGroupRn) prev.adGroupRn = meta.adGroupRn;
  if (!prev.listingGroupType && meta.listingGroupType) prev.listingGroupType = meta.listingGroupType;
  if (!prev.parentCriterionRn && meta.parentCriterionRn) prev.parentCriterionRn = meta.parentCriterionRn;
  if (meta.campaignRn && prev.campaignRns) prev.campaignRns.add(meta.campaignRn);
  if (meta.adGroupRn && prev.adGroupRns) prev.adGroupRns.add(meta.adGroupRn);
  map.set(key, prev);
}

/**
 * Compute non-overlapping union total across proposal spend coverage descriptors.
 * - Account scope subsumes every other entity in the account.
 * - Campaign scopes union cleanly by campaign resource_name and subsume child ad groups,
 *   ads, criteria, and asset groups belonging to those campaigns.
 * - Ad-group scopes subsume child ads and criteria belonging to those ad groups.
 * - When overlap cannot be resolved into a disjoint union (e.g. a keyword and an ad in
 *   the same ad group without a subsuming ancestor, or missing parent linkage), returns
 *   { canSum: false, reason } so the combined total is omitted instead of double-counting.
 */
function computeProposalSpendTotal(coverages) {
  if (coverages.length === 0) {
    return { canSum: true, totalCostMicros: 0 };
  }

  // 1. Account scope subsumes everything
  const accountCov = coverages.find(c => c.level === 'account');
  if (accountCov) {
    return { canSum: true, totalCostMicros: accountCov.costMicros };
  }

  // 2. Union all campaign-level scopes (campaigns, shared budgets, portfolios, shared lists/assets/asset sets)
  // Populate explicit campaignCosts across all coverages before registering 0-spend covered campaigns
  // so a 0-spend placeholder from one coverage can never mask real spend from another.
  const unionCampaignCosts = new Map(); // campaignRn -> cost_micros
  let hasCampaignScopes = false;
  for (const cov of coverages) {
    if (cov.level !== 'campaigns') continue;
    hasCampaignScopes = true;
    for (const [cRn, micros] of cov.campaignCosts.entries()) {
      const prev = unionCampaignCosts.get(cRn);
      if (prev === undefined || micros > prev) {
        unionCampaignCosts.set(cRn, micros);
      }
    }
  }
  for (const cov of coverages) {
    if (cov.level !== 'campaigns') continue;
    // Ensure 0-spend campaigns in covered set are registered as covered for subsumption
    for (const cRn of cov.campaignRns) {
      if (!unionCampaignCosts.has(cRn)) {
        unionCampaignCosts.set(cRn, 0);
      }
    }
  }

  // 3. Ad-group and asset-group scopes not subsumed by covered campaigns
  const uncoveredAdGroups = new Map(); // agRn -> cost_micros
  const uncoveredAssetGroups = new Map(); // asgRn -> cost_micros

  for (const cov of coverages) {
    if (cov.level === 'ad_group') {
      if (cov.parentCampaignRn && unionCampaignCosts.has(cov.parentCampaignRn)) {
        continue; // subsumed by parent campaign
      }
      if (hasCampaignScopes && !cov.parentCampaignRn) {
        return {
          canSum: false,
          reason: 'Proposal includes campaign-level and ad-group-level scopes whose overlap cannot be resolved; see per-operation figures.',
        };
      }
      if (!uncoveredAdGroups.has(cov.rn)) {
        uncoveredAdGroups.set(cov.rn, cov.costMicros);
      }
    } else if (cov.level === 'asset_group') {
      if (cov.parentCampaignRn && unionCampaignCosts.has(cov.parentCampaignRn)) {
        continue; // subsumed by parent campaign
      }
      if (hasCampaignScopes && !cov.parentCampaignRn) {
        return {
          canSum: false,
          reason: 'Proposal includes campaign-level and asset-group-level scopes whose overlap cannot be resolved; see per-operation figures.',
        };
      }
      if (!uncoveredAssetGroups.has(cov.rn)) {
        uncoveredAssetGroups.set(cov.rn, cov.costMicros);
      }
    }
  }

  // 4. Leaf ad-group entities (ad_group_ad, keyword_criterion, listing_group_criterion)
  const uncoveredLeaves = new Map(); // rn -> cost_micros (non-listing-group leaves + resolved listing-group roots)
  const leafKindsByAdGroup = new Map(); // adGroupRn -> Set<leafKind>
  const listingGroupsByAdGroup = new Map(); // adGroupRn -> Map<rn, cov>

  for (const cov of coverages) {
    if (cov.level !== 'ad_group_leaf') continue;
    if (cov.parentCampaignRn && unionCampaignCosts.has(cov.parentCampaignRn)) {
      continue; // subsumed by parent campaign
    }
    if (cov.parentAdGroupRn && uncoveredAdGroups.has(cov.parentAdGroupRn)) {
      continue; // subsumed by parent ad group
    }
    if ((hasCampaignScopes && !cov.parentCampaignRn) || (uncoveredAdGroups.size > 0 && !cov.parentAdGroupRn)) {
      return {
        canSum: false,
        reason: 'Proposal touches ancestor and child spend scopes whose overlap cannot be resolved; see per-operation figures.',
      };
    }

    const groupKey = cov.parentAdGroupRn || '__unknown__';
    if (!leafKindsByAdGroup.has(groupKey)) {
      leafKindsByAdGroup.set(groupKey, new Set());
    }
    leafKindsByAdGroup.get(groupKey).add(cov.leafKind);

    if (cov.leafKind === 'listing_group_criterion') {
      if (!listingGroupsByAdGroup.has(groupKey)) {
        listingGroupsByAdGroup.set(groupKey, new Map());
      }
      if (!listingGroupsByAdGroup.get(groupKey).has(cov.rn)) {
        listingGroupsByAdGroup.get(groupKey).set(cov.rn, cov);
      }
    } else if (!uncoveredLeaves.has(cov.rn)) {
      uncoveredLeaves.set(cov.rn, cov.costMicros);
    }
  }

  // Different leaf dimensions inside the same ad group (e.g. an ad and a keyword) count the same clicks
  for (const kinds of leafKindsByAdGroup.values()) {
    if (kinds.size > 1) {
      return {
        canSum: false,
        reason: 'Proposal touches overlapping spend dimensions (e.g. ads and criteria) in the same ad group; combined total omitted to avoid double-counting.',
      };
    }
  }

  // Resolve Shopping listing-group hierarchy overlap within each ad group:
  // - Descendants whose parent_ad_group_criterion chain reaches another covered node in the batch are subsumed.
  // - Multiple remaining UNIT nodes are disjoint leaves and can be summed cleanly.
  // - Multiple remaining nodes where any is a SUBDIVISION (or unknown type) may still overlap via
  //   intermediate nodes outside the batch, so omit the combined total rather than double-counting.
  for (const groupNodes of listingGroupsByAdGroup.values()) {
    const topNodes = [];
    for (const cov of groupNodes.values()) {
      let cursor = cov.parentCriterionRn;
      let subsumed = false;
      const visited = new Set([cov.rn]);
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        if (groupNodes.has(cursor)) {
          subsumed = true;
          break;
        }
        cursor = null;
      }
      if (!subsumed) {
        topNodes.push(cov);
      }
    }

    if (topNodes.length > 1 && topNodes.some(n => n.listingGroupType !== 'UNIT')) {
      return {
        canSum: false,
        reason:
          'Proposal touches multiple Shopping listing-group scopes including a subdivision (or unknown node type) ' +
          'whose overlap cannot be resolved; combined total omitted to avoid double-counting.',
      };
    }

    for (const cov of topNodes) {
      if (!uncoveredLeaves.has(cov.rn)) {
        uncoveredLeaves.set(cov.rn, cov.costMicros);
      }
    }
  }

  // 5. Standalone ad entities (can span multiple ad groups/campaigns)
  const uncoveredAds = new Map(); // adRn -> cost_micros
  for (const cov of coverages) {
    if (cov.level !== 'ad') continue;
    const hasParentInfo = cov.parentCampaignRns.size > 0 || cov.parentAdGroupRns.size > 0;
    const subsumedByCampaigns =
      cov.parentCampaignRns.size > 0 &&
      [...cov.parentCampaignRns].every(cRn => unionCampaignCosts.has(cRn));
    const subsumedByAdGroups =
      cov.parentAdGroupRns.size > 0 &&
      [...cov.parentAdGroupRns].every(agRn => uncoveredAdGroups.has(agRn));
    const allSubsumed = hasParentInfo && (subsumedByCampaigns || subsumedByAdGroups);
    if (allSubsumed) {
      continue;
    }

    const otherScopesPresent =
      hasCampaignScopes || uncoveredAdGroups.size > 0 || uncoveredLeaves.size > 0;
    if (otherScopesPresent) {
      return {
        canSum: false,
        reason: 'Proposal touches standalone ad and other spend scopes whose overlap cannot be resolved; see per-operation figures.',
      };
    }
    if (!uncoveredAds.has(cov.rn)) {
      uncoveredAds.set(cov.rn, cov.costMicros);
    }
  }

  let totalCostMicros = 0;
  for (const micros of unionCampaignCosts.values()) totalCostMicros += micros;
  for (const micros of uncoveredAdGroups.values()) totalCostMicros += micros;
  for (const micros of uncoveredAssetGroups.values()) totalCostMicros += micros;
  for (const micros of uncoveredLeaves.values()) totalCostMicros += micros;
  for (const micros of uncoveredAds.values()) totalCostMicros += micros;

  return { canSum: true, totalCostMicros };
}

/**
 * Run Phase 5 shared-impact and trailing 30-day spend lookups for a validated batch.
 * Never throws: any failed lookup degrades to status: "not_available".
 *
 * @param {Object} customer - Resolved Google Ads Customer client
 * @param {Array<Object>} normalizedOps - Normalized Opteo-format operations
 * @param {Object} options
 * @param {string} options.customerId
 * @param {string} [options.credentialKey='default']
 * @param {Map<string, Object>} [options.beforeRecords] - Optional before-state records from Phase 4 diff
 * @param {number} [options.maxSharedCampaignsDetail=10]
 * @param {number} [options.maxSpendEntitiesDetail=10]
 * @returns {Promise<{
 *   perOperation: Array<{ shared_impact?: Object, trailing_30d_spend?: Object }>,
 *   impactSummary: { trailing_30d_spend: Object },
 *   warnings: string[]
 * }>}
 */
export async function buildImpactLookups(
  customer,
  normalizedOps,
  {
    customerId,
    credentialKey = 'default',
    beforeRecords = new Map(),
    maxSharedCampaignsDetail = MAX_SHARED_CAMPAIGNS_DETAIL,
    maxSpendEntitiesDetail = MAX_SPEND_ENTITIES_DETAIL,
  } = {}
) {
  const warnings = [];
  const safeQuery = async (label, gaql) => {
    try {
      const rows = await customer.query(gaql);
      return { ok: true, rows: rows || [] };
    } catch (error) {
      const msg = redactSecrets(error?.message || String(error));
      warnings.push(`${label} lookup failed (not available): ${msg}`);
      return { ok: false, rows: [], error: msg };
    }
  };

  // 1. Collect targets needed for shared-impact and spend queries
  const budgetRns = new Set();
  const portfolioRns = new Set();
  const sharedSetRns = new Set();
  const assetRns = new Set();
  const assetSetRns = new Set();
  let needAccountCampaigns = false;
  let needAccountSpend = false;

  const directCampaignRns = new Set();
  const directAdGroupRns = new Set();
  const directAdGroupAdRns = new Set();
  const directAdRns = new Set();
  const directKeywordCriterionRns = new Set();
  const directListingGroupCriterionRns = new Set();
  const directAssetGroupRns = new Set();

  // Map each operation index to its lookup descriptor
  const opMeta = normalizedOps.map((op) => {
    const entity = op.entity;
    const operation = op.operation || 'create';
    const rn = getOpResourceName(op);
    const before = rn ? beforeRecords.get(rn) : null;

    if (NON_SPEND_ENTITIES.has(entity)) {
      return { kind: 'non_spend', entity };
    }

    if (entity === 'campaign_budget') {
      if (operation !== 'create' && isSafeRn(rn)) {
        budgetRns.add(rn);
        return { kind: 'shared_budget', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'bidding_strategy') {
      if (operation !== 'create' && isSafeRn(rn)) {
        portfolioRns.add(rn);
        return { kind: 'portfolio_bidding_strategy', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'shared_set') {
      if (operation !== 'create' && isSafeRn(rn)) {
        sharedSetRns.add(rn);
        return { kind: 'shared_negative_list', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'shared_criterion') {
      const ssRn = operation === 'create'
        ? op.resource?.shared_set
        : parseParentFromComposite(rn, 'sharedCriteria', 'sharedSets');
      if (isSafeRn(ssRn)) {
        sharedSetRns.add(ssRn);
        return { kind: 'shared_negative_list', targetRn: ssRn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'campaign_shared_set') {
      const campRn = operation === 'create'
        ? op.resource?.campaign
        : (before?.campaign || parseParentFromComposite(rn, 'campaignSharedSets', 'campaigns'));
      if (isSafeRn(campRn)) {
        directCampaignRns.add(campRn);
        return { kind: 'campaign_link', targetRn: campRn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'asset') {
      if (operation !== 'create' && isSafeRn(rn)) {
        assetRns.add(rn);
        return { kind: 'shared_asset', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'asset_set' || entity === 'asset_set_asset') {
      const setRn = entity === 'asset_set'
        ? (operation !== 'create' ? rn : null)
        : (operation === 'create' ? op.resource?.asset_set : parseParentFromComposite(rn, 'assetSetAssets', 'assetSets'));
      if (isSafeRn(setRn)) {
        assetSetRns.add(setRn);
        return { kind: 'shared_asset_set', targetRn: setRn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'conversion_action') {
      needAccountCampaigns = true;
      needAccountSpend = true;
      return { kind: 'conversion_action', targetRn: rn || `customers/${customerId}` };
    }

    if (ACCOUNT_LEVEL_ENTITIES.has(entity)) {
      needAccountCampaigns = true;
      needAccountSpend = true;
      return { kind: 'account', targetRn: `customers/${customerId}` };
    }

    if (entity === 'campaign') {
      if (operation !== 'create' && isSafeRn(rn)) {
        directCampaignRns.add(rn);
        return { kind: 'campaign', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'campaign_criterion' || entity === 'campaign_asset' || entity === 'campaign_asset_set') {
      const seg = entity === 'campaign_criterion'
        ? 'campaignCriteria'
        : entity === 'campaign_asset'
          ? 'campaignAssets'
          : 'campaignAssetSets';
      const campRn = operation === 'create'
        ? op.resource?.campaign
        : (before?.campaign || parseParentFromComposite(rn, seg, 'campaigns'));
      if (isSafeRn(campRn)) {
        directCampaignRns.add(campRn);
        return { kind: 'campaign', targetRn: campRn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'ad_group') {
      if (operation !== 'create' && isSafeRn(rn)) {
        directAdGroupRns.add(rn);
        return { kind: 'ad_group', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'ad_group_asset' || entity === 'ad_group_asset_set') {
      const seg = entity === 'ad_group_asset' ? 'adGroupAssets' : 'adGroupAssetSets';
      const agRn = operation === 'create'
        ? op.resource?.ad_group
        : parseParentFromComposite(rn, seg, 'adGroups');
      if (isSafeRn(agRn)) {
        directAdGroupRns.add(agRn);
        return { kind: 'ad_group', targetRn: agRn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'ad_group_ad') {
      if (operation !== 'create' && isSafeRn(rn)) {
        directAdGroupAdRns.add(rn);
        return { kind: 'ad_group_ad', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'ad') {
      if (operation !== 'create' && isSafeRn(rn)) {
        directAdRns.add(rn);
        return { kind: 'ad', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'ad_group_criterion') {
      if (operation === 'create') {
        if (op.resource?.negative === true && isSafeRn(op.resource?.ad_group)) {
          directAdGroupRns.add(op.resource.ad_group);
          return { kind: 'ad_group', targetRn: op.resource.ad_group };
        }
        return { kind: 'new_create' };
      }
      if (isSafeRn(rn)) {
        // Do NOT infer keyword type when before-state read failed or is absent —
        // querying keyword_view on a non-keyword/negative criterion would falsely yield $0.
        if (!before) {
          return { kind: 'other', targetRn: rn };
        }
        if (before.negative === true) {
          const agRn = before.ad_group || parseParentFromComposite(rn, 'adGroupCriteria', 'adGroups');
          if (isSafeRn(agRn)) {
            directAdGroupRns.add(agRn);
            return { kind: 'ad_group', targetRn: agRn };
          }
          return { kind: 'other', targetRn: rn };
        }
        if (before.type === 'LISTING_GROUP') {
          directListingGroupCriterionRns.add(rn);
          return { kind: 'listing_group_criterion', targetRn: rn };
        }
        if (before.type === 'KEYWORD') {
          directKeywordCriterionRns.add(rn);
          return { kind: 'keyword_criterion', targetRn: rn };
        }
        return { kind: 'other', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (entity === 'asset_group') {
      if (operation !== 'create' && isSafeRn(rn)) {
        directAssetGroupRns.add(rn);
        return { kind: 'asset_group', targetRn: rn };
      }
      return { kind: 'new_create' };
    }

    if (
      entity === 'asset_group_asset' ||
      entity === 'asset_group_signal' ||
      entity === 'asset_group_listing_group_filter'
    ) {
      const seg = entity === 'asset_group_asset'
        ? 'assetGroupAssets'
        : entity === 'asset_group_signal'
          ? 'assetGroupSignals'
          : 'assetGroupListingGroupFilters';
      const agRn = operation === 'create'
        ? op.resource?.asset_group
        : parseParentFromComposite(rn, seg, 'assetGroups');
      if (isSafeRn(agRn)) {
        directAssetGroupRns.add(agRn);
        return { kind: 'asset_group', targetRn: agRn };
      }
      return { kind: 'new_create' };
    }

    if (operation === 'create') {
      return { kind: 'new_create' };
    }

    return { kind: 'other', targetRn: rn };
  });

  // 2. Fetch currency code (cached per credential + customer) only if any op needs spend
  const needsAnySpend = opMeta.some(m => m.kind !== 'new_create' && m.kind !== 'non_spend' && m.kind !== 'other');
  let currency = null;
  if (needsAnySpend) {
    const currencyResult = await getAccountCurrencyCode(customer, { credentialKey, customerId });
    currency = currencyResult.currency;
    if (!currency && currencyResult.error) {
      warnings.push(`Account currency lookup failed (not available): ${currencyResult.error}`);
    }
  }

  // 3. Shared-impact membership lookups (NO metrics/date filter so 0-impression campaigns are included)
  const budgetCampaigns = new Map(); // budgetRn -> { ok, active: Map<campRn, summary>, linkedRns: Set<campRn> }
  const portfolioCampaigns = new Map();
  const sharedSetCampaigns = new Map();
  const assetCampaigns = new Map();
  const assetSetCampaigns = new Map();
  let accountCampaignsState = null;

  const sharedTasks = [];

  if (budgetRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...budgetRns];
      const res = await safeQuery(
        'Shared budget impact',
        `SELECT campaign.resource_name, campaign.id, campaign.name, campaign.status, campaign.campaign_budget FROM campaign WHERE campaign.campaign_budget IN (${quoteInList(rns)})`
      );
      for (const rn of rns) {
        budgetCampaigns.set(rn, { ok: res.ok, active: new Map(), linkedRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const bRn = row?.campaign?.campaign_budget;
          const camp = extractCampaignSummary(row);
          if (!bRn || !camp || !budgetCampaigns.has(bRn)) continue;
          const bucket = budgetCampaigns.get(bRn);
          bucket.linkedRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') bucket.active.set(camp.resource_name, camp);
        }
      }
    })());
  }

  if (portfolioRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...portfolioRns];
      const res = await safeQuery(
        'Portfolio bidding strategy impact',
        `SELECT campaign.resource_name, campaign.id, campaign.name, campaign.status, campaign.bidding_strategy FROM campaign WHERE campaign.bidding_strategy IN (${quoteInList(rns)})`
      );
      for (const rn of rns) {
        portfolioCampaigns.set(rn, { ok: res.ok, active: new Map(), linkedRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const pRn = row?.campaign?.bidding_strategy;
          const camp = extractCampaignSummary(row);
          if (!pRn || !camp || !portfolioCampaigns.has(pRn)) continue;
          const bucket = portfolioCampaigns.get(pRn);
          bucket.linkedRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') bucket.active.set(camp.resource_name, camp);
        }
      }
    })());
  }

  if (sharedSetRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...sharedSetRns];
      const [campLinkRes, custNegRes] = await Promise.all([
        safeQuery(
          'Shared negative list impact (campaign_shared_set)',
          `SELECT campaign_shared_set.shared_set, campaign_shared_set.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign_shared_set WHERE campaign_shared_set.shared_set IN (${quoteInList(rns)})`
        ),
        safeQuery(
          'Shared negative list impact (customer_negative_criterion)',
          `SELECT customer_negative_criterion.type, customer_negative_criterion.negative_keyword_list.shared_set, customer_negative_criterion.placement_list.shared_set FROM customer_negative_criterion WHERE customer_negative_criterion.type IN ('NEGATIVE_KEYWORD_LIST', 'PLACEMENT_LIST')`
        ),
      ]);

      const anyOk = campLinkRes.ok || custNegRes.ok;
      const allOk = campLinkRes.ok && custNegRes.ok;

      for (const rn of rns) {
        sharedSetCampaigns.set(rn, {
          ok: allOk,
          partialOk: anyOk,
          active: new Map(),
          linkedRns: new Set(),
          isCustomerLevel: false,
        });
      }

      if (campLinkRes.ok) {
        for (const row of campLinkRes.rows) {
          const ssRn = row?.campaign_shared_set?.shared_set;
          const linkStatus = normalizeStatus(row?.campaign_shared_set?.status, 'CampaignSharedSetStatus');
          const camp = extractCampaignSummary(row);
          if (!ssRn || !camp || !sharedSetCampaigns.has(ssRn)) continue;
          // Exclude REMOVED relationships (unlinked campaigns); keep PAUSED/REMOVED campaigns with active links
          if (linkStatus === 'REMOVED') continue;
          const bucket = sharedSetCampaigns.get(ssRn);
          bucket.linkedRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') {
            bucket.active.set(camp.resource_name, camp);
          }
        }
      }

      if (custNegRes.ok) {
        for (const row of custNegRes.rows) {
          const cnc = row?.customer_negative_criterion;
          const ssRn =
            cnc?.negative_keyword_list?.shared_set ||
            cnc?.placement_list?.shared_set ||
            null;
          if (ssRn && sharedSetCampaigns.has(ssRn)) {
            sharedSetCampaigns.get(ssRn).isCustomerLevel = true;
            needAccountCampaigns = true;
            needAccountSpend = true;
          }
        }
      }
    })());
  }

  if (assetRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...assetRns];
      const inList = quoteInList(rns);
      const [campAssetRes, adGroupAssetRes, assetGroupAssetRes, custAssetRes] = await Promise.all([
        safeQuery('Shared asset (campaign_asset)', `SELECT campaign_asset.asset, campaign_asset.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign_asset WHERE campaign_asset.asset IN (${inList})`),
        safeQuery('Shared asset (ad_group_asset)', `SELECT ad_group_asset.asset, ad_group_asset.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM ad_group_asset WHERE ad_group_asset.asset IN (${inList})`),
        safeQuery('Shared asset (asset_group_asset)', `SELECT asset_group_asset.asset, asset_group_asset.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM asset_group_asset WHERE asset_group_asset.asset IN (${inList})`),
        safeQuery('Shared asset (customer_asset)', `SELECT customer_asset.asset, customer_asset.status FROM customer_asset WHERE customer_asset.asset IN (${inList})`),
      ]);

      const anyOk = campAssetRes.ok || adGroupAssetRes.ok || assetGroupAssetRes.ok || custAssetRes.ok;
      const allOk = campAssetRes.ok && adGroupAssetRes.ok && assetGroupAssetRes.ok && custAssetRes.ok;

      for (const rn of rns) {
        assetCampaigns.set(rn, {
          ok: allOk,
          partialOk: anyOk,
          active: new Map(),
          linkedRns: new Set(),
          isCustomerLevel: false,
        });
      }

      const ingestLinkRows = (res, linkKey) => {
        if (!res.ok) return;
        for (const row of res.rows) {
          const aRn = row?.[linkKey]?.asset;
          const linkStatus = normalizeStatus(row?.[linkKey]?.status, 'AssetLinkStatus');
          const camp = extractCampaignSummary(row);
          if (!aRn || !camp || !assetCampaigns.has(aRn)) continue;
          if (linkStatus === 'REMOVED') continue;
          const bucket = assetCampaigns.get(aRn);
          bucket.linkedRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') {
            bucket.active.set(camp.resource_name, camp);
          }
        }
      };

      ingestLinkRows(campAssetRes, 'campaign_asset');
      ingestLinkRows(adGroupAssetRes, 'ad_group_asset');
      ingestLinkRows(assetGroupAssetRes, 'asset_group_asset');

      if (custAssetRes.ok) {
        for (const row of custAssetRes.rows) {
          const aRn = row?.customer_asset?.asset;
          const linkStatus = normalizeStatus(row?.customer_asset?.status, 'AssetLinkStatus');
          if (aRn && assetCampaigns.has(aRn) && linkStatus !== 'REMOVED') {
            assetCampaigns.get(aRn).isCustomerLevel = true;
            needAccountCampaigns = true;
            needAccountSpend = true;
          }
        }
      }
    })());
  }

  if (assetSetRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...assetSetRns];
      const inList = quoteInList(rns);
      const [campSetRes, agSetRes, custSetRes] = await Promise.all([
        safeQuery('Shared asset set (campaign_asset_set)', `SELECT campaign_asset_set.asset_set, campaign_asset_set.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign_asset_set WHERE campaign_asset_set.asset_set IN (${inList})`),
        safeQuery('Shared asset set (ad_group_asset_set)', `SELECT ad_group_asset_set.asset_set, ad_group_asset_set.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM ad_group_asset_set WHERE ad_group_asset_set.asset_set IN (${inList})`),
        safeQuery('Shared asset set (customer_asset_set)', `SELECT customer_asset_set.asset_set, customer_asset_set.status FROM customer_asset_set WHERE customer_asset_set.asset_set IN (${inList})`),
      ]);

      const anyOk = campSetRes.ok || agSetRes.ok || custSetRes.ok;
      const allOk = campSetRes.ok && agSetRes.ok && custSetRes.ok;

      for (const rn of rns) {
        assetSetCampaigns.set(rn, {
          ok: allOk,
          partialOk: anyOk,
          active: new Map(),
          linkedRns: new Set(),
          isCustomerLevel: false,
        });
      }

      const ingestAssetSetRows = (res, linkKey) => {
        if (!res.ok) return;
        for (const row of res.rows) {
          const setRn = row?.[linkKey]?.asset_set;
          const linkStatus = normalizeStatus(row?.[linkKey]?.status, 'AssetSetLinkStatus');
          const camp = extractCampaignSummary(row);
          if (!setRn || !camp || !assetSetCampaigns.has(setRn)) continue;
          if (linkStatus === 'REMOVED') continue;
          const bucket = assetSetCampaigns.get(setRn);
          bucket.linkedRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') {
            bucket.active.set(camp.resource_name, camp);
          }
        }
      };

      ingestAssetSetRows(campSetRes, 'campaign_asset_set');
      ingestAssetSetRows(agSetRes, 'ad_group_asset_set');

      if (custSetRes.ok) {
        for (const row of custSetRes.rows) {
          const setRn = row?.customer_asset_set?.asset_set;
          const linkStatus = normalizeStatus(row?.customer_asset_set?.status, 'AssetSetLinkStatus');
          if (setRn && assetSetCampaigns.has(setRn) && linkStatus !== 'REMOVED') {
            assetSetCampaigns.get(setRn).isCustomerLevel = true;
            needAccountCampaigns = true;
            needAccountSpend = true;
          }
        }
      }
    })());
  }

  await Promise.all(sharedTasks);

  // Fetch account-wide active campaigns if needed (conversion actions, account-level ops, customer-level shared assets/sets)
  if (needAccountCampaigns) {
    const res = await safeQuery(
      'Account-level affected campaigns',
      `SELECT campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.status != 'REMOVED' LIMIT 10000`
    );
    const active = new Map();
    if (res.ok) {
      for (const row of res.rows) {
        const camp = extractCampaignSummary(row);
        if (camp) active.set(camp.resource_name, camp);
      }
    }
    accountCampaignsState = { ok: res.ok, active };
  }

  // 4. Trailing 30-day spend lookups (STRICTLY NO STATUS FILTER!)
  const campaignSpendNeeded = new Set(directCampaignRns);
  for (const bucket of sharedSetCampaigns.values()) {
    if (!bucket.isCustomerLevel) {
      for (const cRn of bucket.linkedRns) campaignSpendNeeded.add(cRn);
    }
  }
  for (const bucket of assetCampaigns.values()) {
    if (!bucket.isCustomerLevel) {
      for (const cRn of bucket.linkedRns) campaignSpendNeeded.add(cRn);
    }
  }
  for (const bucket of assetSetCampaigns.values()) {
    if (!bucket.isCustomerLevel) {
      for (const cRn of bucket.linkedRns) campaignSpendNeeded.add(cRn);
    }
  }

  const campaignSpendByRn = new Map();
  let campaignSpendOk = true;

  const budgetSpendByRn = new Map();
  const budgetCampaignCosts = new Map(); // budgetRn -> Map<campRn, cost_micros>
  let budgetSpendOk = true;

  const portfolioSpendByRn = new Map();
  const portfolioCampaignCosts = new Map(); // portfolioRn -> Map<campRn, cost_micros>
  let portfolioSpendOk = true;

  const adGroupSpendByRn = new Map();
  let adGroupSpendOk = true;

  const adGroupAdSpendByRn = new Map();
  let adGroupAdSpendOk = true;

  const adSpendByRn = new Map();
  let adSpendOk = true;

  const keywordSpendByRn = new Map();
  let keywordSpendOk = true;

  const listingGroupSpendByRn = new Map();
  let listingGroupSpendOk = true;

  const assetGroupSpendByRn = new Map();
  let assetGroupSpendOk = true;

  let accountSpendState = null;

  const spendTasks = [];

  if (campaignSpendNeeded.size > 0) {
    spendTasks.push((async () => {
      const rns = [...campaignSpendNeeded];
      const res = await safeQuery(
        'Trailing 30d campaign spend',
        `SELECT campaign.resource_name, campaign.id, campaign.name, metrics.cost_micros FROM campaign WHERE campaign.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      campaignSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.campaign?.resource_name;
          if (rn) {
            addCost(campaignSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'campaign',
              name: row?.campaign?.name || '',
            });
          }
        }
      }
    })());
  }

  if (budgetRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...budgetRns];
      // NO status filter: sums across all campaigns (enabled, paused, removed) that used this budget
      const res = await safeQuery(
        'Trailing 30d shared budget spend',
        `SELECT campaign.resource_name, campaign.name, campaign.campaign_budget, metrics.cost_micros FROM campaign WHERE campaign.campaign_budget IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      budgetSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const bRn = row?.campaign?.campaign_budget;
          const cRn = row?.campaign?.resource_name;
          const micros = Number(row?.metrics?.cost_micros || 0);
          if (bRn) {
            addCost(budgetSpendByRn, bRn, micros, {
              entity: 'campaign_budget',
              name: beforeRecords.get(bRn)?.name || '',
            });
            if (cRn) {
              if (!budgetCampaignCosts.has(bRn)) budgetCampaignCosts.set(bRn, new Map());
              const cMap = budgetCampaignCosts.get(bRn);
              cMap.set(cRn, (cMap.get(cRn) || 0) + micros);
            }
          }
        }
      }
    })());
  }

  if (portfolioRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...portfolioRns];
      // NO status filter: sums across all campaigns that used this portfolio bidding strategy
      const res = await safeQuery(
        'Trailing 30d portfolio bidding strategy spend',
        `SELECT campaign.resource_name, campaign.name, campaign.bidding_strategy, metrics.cost_micros FROM campaign WHERE campaign.bidding_strategy IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      portfolioSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const pRn = row?.campaign?.bidding_strategy;
          const cRn = row?.campaign?.resource_name;
          const micros = Number(row?.metrics?.cost_micros || 0);
          if (pRn) {
            addCost(portfolioSpendByRn, pRn, micros, {
              entity: 'bidding_strategy',
              name: beforeRecords.get(pRn)?.name || '',
            });
            if (cRn) {
              if (!portfolioCampaignCosts.has(pRn)) portfolioCampaignCosts.set(pRn, new Map());
              const cMap = portfolioCampaignCosts.get(pRn);
              cMap.set(cRn, (cMap.get(cRn) || 0) + micros);
            }
          }
        }
      }
    })());
  }

  if (directAdGroupRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directAdGroupRns];
      const res = await safeQuery(
        'Trailing 30d ad_group spend',
        `SELECT ad_group.resource_name, ad_group.name, campaign.resource_name, metrics.cost_micros FROM ad_group WHERE ad_group.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group?.resource_name;
          if (rn) {
            addCost(adGroupSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group',
              name: row?.ad_group?.name || '',
              campaignRn: row?.campaign?.resource_name || null,
            });
          }
        }
      }
    })());
  }

  if (directAdGroupAdRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directAdGroupAdRns];
      const res = await safeQuery(
        'Trailing 30d ad_group_ad spend',
        `SELECT ad_group_ad.resource_name, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM ad_group_ad WHERE ad_group_ad.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adGroupAdSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_ad?.resource_name;
          if (rn) {
            addCost(adGroupAdSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group_ad',
              campaignRn: row?.campaign?.resource_name || null,
              adGroupRn: row?.ad_group?.resource_name || null,
            });
          }
        }
      }
    })());
  }

  if (directAdRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directAdRns];
      const res = await safeQuery(
        'Trailing 30d ad spend',
        `SELECT ad_group_ad.ad.resource_name, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM ad_group_ad WHERE ad_group_ad.ad.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_ad?.ad?.resource_name;
          if (rn) {
            if (!adSpendByRn.has(rn)) {
              adSpendByRn.set(rn, {
                cost_micros: 0,
                entity: 'ad',
                campaignRns: new Set(),
                adGroupRns: new Set(),
              });
            }
            addCost(adSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad',
              campaignRn: row?.campaign?.resource_name || null,
              adGroupRn: row?.ad_group?.resource_name || null,
            });
          }
        }
      }
    })());
  }

  if (directKeywordCriterionRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directKeywordCriterionRns];
      const res = await safeQuery(
        'Trailing 30d keyword spend',
        `SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM keyword_view WHERE ad_group_criterion.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      keywordSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_criterion?.resource_name;
          if (rn) {
            addCost(keywordSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group_criterion',
              name: row?.ad_group_criterion?.keyword?.text || '',
              campaignRn: row?.campaign?.resource_name || null,
              adGroupRn: row?.ad_group?.resource_name || null,
            });
          }
        }
      }
    })());
  }

  if (directListingGroupCriterionRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directListingGroupCriterionRns];
      const res = await safeQuery(
        'Trailing 30d product_group spend',
        `SELECT ad_group_criterion.resource_name, ad_group_criterion.listing_group.type, ad_group_criterion.listing_group.parent_ad_group_criterion, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM product_group_view WHERE ad_group_criterion.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      listingGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_criterion?.resource_name;
          if (rn) {
            const rawLgType = row?.ad_group_criterion?.listing_group?.type;
            addCost(listingGroupSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group_criterion',
              campaignRn: row?.campaign?.resource_name || null,
              adGroupRn: row?.ad_group?.resource_name || null,
              listingGroupType: rawLgType !== undefined && rawLgType !== null
                ? normalizeStatus(rawLgType, 'ListingGroupType')
                : null,
              parentCriterionRn: row?.ad_group_criterion?.listing_group?.parent_ad_group_criterion || null,
            });
          }
        }
      }
    })());
  }

  if (directAssetGroupRns.size > 0) {
    spendTasks.push((async () => {
      const rns = [...directAssetGroupRns];
      const res = await safeQuery(
        'Trailing 30d asset_group spend',
        `SELECT asset_group.resource_name, asset_group.name, campaign.resource_name, metrics.cost_micros FROM asset_group WHERE asset_group.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      assetGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.asset_group?.resource_name;
          if (rn) {
            addCost(assetGroupSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'asset_group',
              name: row?.asset_group?.name || '',
              campaignRn: row?.campaign?.resource_name || null,
            });
          }
        }
      }
    })());
  }

  if (needAccountSpend) {
    spendTasks.push((async () => {
      // NO status filter: sums account-wide spend across all campaigns (enabled, paused, removed)
      const res = await safeQuery(
        'Trailing 30d account spend',
        `SELECT metrics.cost_micros FROM customer WHERE segments.date DURING LAST_30_DAYS`
      );
      let totalMicros = 0;
      if (res.ok) {
        for (const row of res.rows) {
          totalMicros += Number(row?.metrics?.cost_micros || 0);
        }
      }
      accountSpendState = { ok: res.ok, cost_micros: totalMicros };
    })());
  }

  await Promise.all(spendTasks);

  // 5. Assemble per-operation shared_impact + trailing_30d_spend AND non-overlapping proposal-level summary
  const summaryEntities = new Map(); // dedupeKey -> { entity, resource_name, name, amount, cost_micros }
  const spendCoverages = [];
  let anySpendAvailable = false;
  let anySpendUnavailable = false;

  const makeAvailableSpend = (
    costMicros,
    scope,
    dedupeKey,
    entityLabel,
    { name = '', isUpperBound = false, coverage = null } = {}
  ) => {
    if (!currency) {
      anySpendUnavailable = true;
      return { status: 'not_available', reason: 'not available' };
    }
    anySpendAvailable = true;
    if (coverage) {
      spendCoverages.push(coverage);
    }
    if (dedupeKey && !summaryEntities.has(dedupeKey)) {
      summaryEntities.set(dedupeKey, {
        entity: entityLabel,
        resource_name: dedupeKey,
        ...(name ? { name } : {}),
        amount: microsToCurrencyAmount(costMicros),
        cost_micros: costMicros,
      });
    }
    return {
      status: 'available',
      currency,
      amount: microsToCurrencyAmount(costMicros),
      cost_micros: costMicros,
      scope,
      ...(isUpperBound ? { is_upper_bound: true } : {}),
    };
  };

  const makeUnavailableSpend = () => {
    anySpendUnavailable = true;
    return { status: 'not_available', reason: 'not available' };
  };

  const buildCampaignSetCoverage = (rnSet, customCostMap = null) => {
    const campaignCosts = new Map();
    const campaignRns = new Set(rnSet);
    if (customCostMap) {
      for (const [cRn, micros] of customCostMap.entries()) {
        campaignRns.add(cRn);
        campaignCosts.set(cRn, micros);
      }
    } else {
      for (const cRn of rnSet) {
        campaignCosts.set(cRn, campaignSpendByRn.get(cRn)?.cost_micros || 0);
      }
    }
    return { level: 'campaigns', campaignRns, campaignCosts };
  };

  const sumCampaignSpendForSet = (rnSet) => {
    let total = 0;
    for (const cRn of rnSet) {
      total += campaignSpendByRn.get(cRn)?.cost_micros || 0;
    }
    return total;
  };

  const perOperation = opMeta.map((meta, idx) => {
    const op = normalizedOps[idx];
    const out = {};

    switch (meta.kind) {
      case 'shared_budget': {
        const bucket = budgetCampaigns.get(meta.targetRn);
        out.shared_impact = bucket?.ok
          ? { status: 'available', scope: 'shared_budget', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'shared_budget', reason: 'not available' };
        const micros = budgetSpendByRn.get(meta.targetRn)?.cost_micros || 0;
        const cMap = budgetCampaignCosts.get(meta.targetRn) || new Map();
        out.trailing_30d_spend = budgetSpendOk
          ? makeAvailableSpend(micros, 'shared_campaigns', meta.targetRn, 'campaign_budget', {
              name: beforeRecords.get(meta.targetRn)?.name || '',
              coverage: buildCampaignSetCoverage(bucket?.linkedRns || new Set(), cMap),
            })
          : makeUnavailableSpend();
        break;
      }

      case 'portfolio_bidding_strategy': {
        const bucket = portfolioCampaigns.get(meta.targetRn);
        out.shared_impact = bucket?.ok
          ? { status: 'available', scope: 'portfolio_bidding_strategy', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'portfolio_bidding_strategy', reason: 'not available' };
        const micros = portfolioSpendByRn.get(meta.targetRn)?.cost_micros || 0;
        const cMap = portfolioCampaignCosts.get(meta.targetRn) || new Map();
        out.trailing_30d_spend = portfolioSpendOk
          ? makeAvailableSpend(micros, 'shared_campaigns', meta.targetRn, 'bidding_strategy', {
              name: beforeRecords.get(meta.targetRn)?.name || '',
              coverage: buildCampaignSetCoverage(bucket?.linkedRns || new Set(), cMap),
            })
          : makeUnavailableSpend();
        break;
      }

      case 'shared_negative_list': {
        const bucket = sharedSetCampaigns.get(meta.targetRn);
        if (!bucket || !bucket.partialOk) {
          out.shared_impact = { status: 'not_available', scope: 'shared_negative_list', reason: 'not available' };
          out.trailing_30d_spend = makeUnavailableSpend();
        } else if (bucket.isCustomerLevel) {
          out.shared_impact = accountCampaignsState?.ok
            ? {
                status: 'available',
                scope: 'shared_negative_list',
                account_level: true,
                is_upper_bound: true,
                note:
                  'Linked at the account level via customer_negative_criterion; ' +
                  'all active campaigns in the account are shown as an upper bound.',
                ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail),
              }
            : { status: 'not_available', scope: 'shared_negative_list', reason: 'not available' };
          out.trailing_30d_spend = accountSpendState?.ok
            ? makeAvailableSpend(accountSpendState.cost_micros, 'account_upper_bound', `customers/${customerId}`, 'customer', {
                isUpperBound: true,
                coverage: { level: 'account', costMicros: accountSpendState.cost_micros },
              })
            : makeUnavailableSpend();
        } else {
          out.shared_impact = bucket.ok
            ? { status: 'available', scope: 'shared_negative_list', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_negative_list', reason: 'not available' };
          out.trailing_30d_spend = (bucket.ok && campaignSpendOk)
            ? makeAvailableSpend(sumCampaignSpendForSet(bucket.linkedRns), 'shared_campaigns', meta.targetRn, 'shared_set', {
                name: beforeRecords.get(meta.targetRn)?.name || '',
                coverage: buildCampaignSetCoverage(bucket.linkedRns),
              })
            : makeUnavailableSpend();
        }
        break;
      }

      case 'shared_asset': {
        const bucket = assetCampaigns.get(meta.targetRn);
        if (!bucket || !bucket.partialOk) {
          out.shared_impact = { status: 'not_available', scope: 'shared_asset', reason: 'not available' };
          out.trailing_30d_spend = makeUnavailableSpend();
        } else if (bucket.isCustomerLevel) {
          out.shared_impact = accountCampaignsState?.ok
            ? { status: 'available', scope: 'shared_asset', account_level: true, ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_asset', reason: 'not available' };
          out.trailing_30d_spend = accountSpendState?.ok
            ? makeAvailableSpend(accountSpendState.cost_micros, 'account', `customers/${customerId}`, 'customer', {
                coverage: { level: 'account', costMicros: accountSpendState.cost_micros },
              })
            : makeUnavailableSpend();
        } else {
          out.shared_impact = bucket.ok
            ? { status: 'available', scope: 'shared_asset', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_asset', reason: 'not available' };
          out.trailing_30d_spend = (bucket.ok && campaignSpendOk)
            ? makeAvailableSpend(sumCampaignSpendForSet(bucket.linkedRns), 'shared_campaigns', meta.targetRn, 'asset', {
                coverage: buildCampaignSetCoverage(bucket.linkedRns),
              })
            : makeUnavailableSpend();
        }
        break;
      }

      case 'shared_asset_set': {
        const bucket = assetSetCampaigns.get(meta.targetRn);
        if (!bucket || !bucket.partialOk) {
          out.shared_impact = { status: 'not_available', scope: 'shared_asset_set', reason: 'not available' };
          out.trailing_30d_spend = makeUnavailableSpend();
        } else if (bucket.isCustomerLevel) {
          out.shared_impact = accountCampaignsState?.ok
            ? { status: 'available', scope: 'shared_asset_set', account_level: true, ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_asset_set', reason: 'not available' };
          out.trailing_30d_spend = accountSpendState?.ok
            ? makeAvailableSpend(accountSpendState.cost_micros, 'account', `customers/${customerId}`, 'customer', {
                coverage: { level: 'account', costMicros: accountSpendState.cost_micros },
              })
            : makeUnavailableSpend();
        } else {
          out.shared_impact = bucket.ok
            ? { status: 'available', scope: 'shared_asset_set', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_asset_set', reason: 'not available' };
          out.trailing_30d_spend = (bucket.ok && campaignSpendOk)
            ? makeAvailableSpend(sumCampaignSpendForSet(bucket.linkedRns), 'shared_campaigns', meta.targetRn, 'asset_set', {
                coverage: buildCampaignSetCoverage(bucket.linkedRns),
              })
            : makeUnavailableSpend();
        }
        break;
      }

      case 'conversion_action': {
        out.shared_impact = accountCampaignsState?.ok
          ? {
              status: 'available',
              scope: 'conversion_action',
              account_level: true,
              is_upper_bound: true,
              note:
                'Account-wide upper bound: actual affected campaigns depend on customer/campaign conversion goals, ' +
                'custom goals, and primary_for_goal settings (manager-owned conversion actions may also affect other accounts).',
              ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail),
            }
          : { status: 'not_available', scope: 'conversion_action', reason: 'not available' };
        out.trailing_30d_spend = accountSpendState?.ok
          ? makeAvailableSpend(accountSpendState.cost_micros, 'account_upper_bound', `customers/${customerId}`, 'customer', {
              isUpperBound: true,
              coverage: { level: 'account', costMicros: accountSpendState.cost_micros },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'account': {
        out.shared_impact = accountCampaignsState?.ok
          ? { status: 'available', scope: 'account', account_level: true, ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'account', reason: 'not available' };
        out.trailing_30d_spend = accountSpendState?.ok
          ? makeAvailableSpend(accountSpendState.cost_micros, 'account', `customers/${customerId}`, 'customer', {
              coverage: { level: 'account', costMicros: accountSpendState.cost_micros },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'campaign':
      case 'campaign_link': {
        const entry = campaignSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        out.trailing_30d_spend = campaignSpendOk
          ? makeAvailableSpend(micros, 'campaign', meta.targetRn, 'campaign', {
              name: entry?.name || beforeRecords.get(meta.targetRn)?.name || '',
              coverage: {
                level: 'campaigns',
                campaignRns: new Set([meta.targetRn]),
                campaignCosts: new Map([[meta.targetRn, micros]]),
              },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'ad_group': {
        const entry = adGroupSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        const parentCampaignRn = entry?.campaignRn || beforeRecords.get(meta.targetRn)?.campaign || null;
        out.trailing_30d_spend = adGroupSpendOk
          ? makeAvailableSpend(micros, 'ad_group', meta.targetRn, 'ad_group', {
              name: entry?.name || beforeRecords.get(meta.targetRn)?.name || '',
              coverage: { level: 'ad_group', rn: meta.targetRn, parentCampaignRn, costMicros: micros },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'ad_group_ad': {
        const entry = adGroupAdSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        const parentAdGroupRn =
          entry?.adGroupRn ||
          beforeRecords.get(meta.targetRn)?.ad_group ||
          parseParentFromComposite(meta.targetRn, 'adGroupAds', 'adGroups');
        const parentCampaignRn = entry?.campaignRn || (parentAdGroupRn ? beforeRecords.get(parentAdGroupRn)?.campaign : null) || null;
        out.trailing_30d_spend = adGroupAdSpendOk
          ? makeAvailableSpend(micros, 'ad_group_ad', meta.targetRn, 'ad_group_ad', {
              coverage: {
                level: 'ad_group_leaf',
                leafKind: 'ad_group_ad',
                rn: meta.targetRn,
                parentCampaignRn,
                parentAdGroupRn,
                costMicros: micros,
              },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'ad': {
        const entry = adSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        out.trailing_30d_spend = adSpendOk
          ? makeAvailableSpend(micros, 'ad', meta.targetRn, 'ad', {
              coverage: {
                level: 'ad',
                rn: meta.targetRn,
                parentCampaignRns: entry?.campaignRns || new Set(),
                parentAdGroupRns: entry?.adGroupRns || new Set(),
                costMicros: micros,
              },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'keyword_criterion': {
        const entry = keywordSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        const parentAdGroupRn =
          entry?.adGroupRn ||
          beforeRecords.get(meta.targetRn)?.ad_group ||
          parseParentFromComposite(meta.targetRn, 'adGroupCriteria', 'adGroups');
        const parentCampaignRn = entry?.campaignRn || (parentAdGroupRn ? beforeRecords.get(parentAdGroupRn)?.campaign : null) || null;
        out.trailing_30d_spend = keywordSpendOk
          ? makeAvailableSpend(micros, 'ad_group_criterion', meta.targetRn, 'ad_group_criterion', {
              name: entry?.name || '',
              coverage: {
                level: 'ad_group_leaf',
                leafKind: 'keyword_criterion',
                rn: meta.targetRn,
                parentCampaignRn,
                parentAdGroupRn,
                costMicros: micros,
              },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'listing_group_criterion': {
        const entry = listingGroupSpendByRn.get(meta.targetRn);
        const beforeLg = beforeRecords.get(meta.targetRn)?.listing_group;
        const micros = entry?.cost_micros || 0;
        const parentAdGroupRn =
          entry?.adGroupRn ||
          beforeRecords.get(meta.targetRn)?.ad_group ||
          parseParentFromComposite(meta.targetRn, 'adGroupCriteria', 'adGroups');
        const parentCampaignRn = entry?.campaignRn || (parentAdGroupRn ? beforeRecords.get(parentAdGroupRn)?.campaign : null) || null;
        const rawBeforeLgType = beforeLg?.type;
        const listingGroupType =
          entry?.listingGroupType ||
          (rawBeforeLgType !== undefined && rawBeforeLgType !== null
            ? normalizeStatus(rawBeforeLgType, 'ListingGroupType')
            : 'UNKNOWN');
        const parentCriterionRn = entry?.parentCriterionRn || beforeLg?.parent_ad_group_criterion || null;
        out.trailing_30d_spend = listingGroupSpendOk
          ? makeAvailableSpend(micros, 'ad_group_criterion', meta.targetRn, 'ad_group_criterion', {
              coverage: {
                level: 'ad_group_leaf',
                leafKind: 'listing_group_criterion',
                rn: meta.targetRn,
                parentCampaignRn,
                parentAdGroupRn,
                listingGroupType,
                parentCriterionRn,
                costMicros: micros,
              },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'asset_group': {
        const entry = assetGroupSpendByRn.get(meta.targetRn);
        const micros = entry?.cost_micros || 0;
        const parentCampaignRn = entry?.campaignRn || beforeRecords.get(meta.targetRn)?.campaign || null;
        out.trailing_30d_spend = assetGroupSpendOk
          ? makeAvailableSpend(micros, 'asset_group', meta.targetRn, 'asset_group', {
              name: entry?.name || beforeRecords.get(meta.targetRn)?.name || '',
              coverage: { level: 'asset_group', rn: meta.targetRn, parentCampaignRn, costMicros: micros },
            })
          : makeUnavailableSpend();
        break;
      }

      case 'non_spend': {
        out.trailing_30d_spend = {
          status: 'not_applicable',
          reason: `${op.entity} is organizational metadata and does not accrue spend.`,
        };
        break;
      }

      case 'new_create': {
        out.trailing_30d_spend = { status: 'not_applicable', reason: `New ${op.entity} has no prior spend.` };
        break;
      }

      default: {
        out.trailing_30d_spend = makeUnavailableSpend();
        break;
      }
    }

    return out;
  });

  // 6. Cap per-entity spend detail and aggregate non-overlapping union total
  const sortedEntities = [...summaryEntities.values()].sort((a, b) => b.cost_micros - a.cost_micros);
  const detailedEntities = sortedEntities.slice(0, maxSpendEntitiesDetail);
  const remainderEntities = sortedEntities.slice(maxSpendEntitiesDetail);

  let spendSummary;
  if (!anySpendAvailable && anySpendUnavailable) {
    spendSummary = {
      status: 'not_available',
      currency: currency || null,
      reason: 'not available',
    };
  } else if (!anySpendAvailable && !anySpendUnavailable) {
    spendSummary = {
      status: 'not_applicable',
      currency: currency || null,
      total_amount: 0,
      total_cost_micros: 0,
      entities: [],
    };
  } else {
    const unionTotal = computeProposalSpendTotal(spendCoverages);
    const rawEntitiesSum = sortedEntities.reduce((sum, e) => sum + e.cost_micros, 0);
    const entitiesOverlap = !unionTotal.canSum || rawEntitiesSum !== unionTotal.totalCostMicros;
    const otherCostMicros = remainderEntities.reduce((sum, e) => sum + e.cost_micros, 0);
    spendSummary = {
      status: anySpendUnavailable ? 'partial' : 'available',
      currency,
      ...(unionTotal.canSum
        ? {
            total_amount: microsToCurrencyAmount(unionTotal.totalCostMicros),
            total_cost_micros: unionTotal.totalCostMicros,
          }
        : {
            total_omitted_reason: unionTotal.reason,
          }),
      entities: detailedEntities,
      ...(remainderEntities.length > 0
        ? {
            other_entities: !entitiesOverlap
              ? {
                  count: remainderEntities.length,
                  amount: microsToCurrencyAmount(otherCostMicros),
                  cost_micros: otherCostMicros,
                }
              : {
                  count: remainderEntities.length,
                },
          }
        : {}),
    };
  }

  return {
    perOperation,
    impactSummary: {
      trailing_30d_spend: spendSummary,
    },
    warnings,
  };
}
