/**
 * Impact lookups for propose_changes:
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
  return Array.from(rns, rn => `'${rn.replace(/'/g, "\\'")}'`).join(', ');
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

// Membership queries deliberately omit metrics and dates. Campaigns with no
// impressions still matter for a shared edit. A removed link never counts.
const CAMPAIGN_FIELDS = 'campaign.resource_name, campaign.id, campaign.name, campaign.status';

function campaignLinks(rns, complete) {
  return new Map([...rns].map(rn => [rn, {
    ok: complete, active: new Map(), linkedRns: new Set(), isCustomerLevel: false,
  }]));
}

function linkCampaign(bucket, row) {
  if (!bucket) return;
  const campaign = extractCampaignSummary(row);
  if (!campaign) return;
  bucket.linkedRns.add(campaign.resource_name);
  if (campaign.status !== 'REMOVED') bucket.active.set(campaign.resource_name, campaign);
}

async function loadCampaignOwners(query, rns, field, label) {
  if (!rns.size) return new Map();
  const result = await query(label,
    `SELECT ${CAMPAIGN_FIELDS}, campaign.${field} FROM campaign WHERE campaign.${field} IN (${quoteInList(rns)})`);
  const owners = campaignLinks(rns, result.ok);
  for (const row of result.rows) linkCampaign(owners.get(row?.campaign?.[field]), row);
  return owners;
}

async function loadNegativeLists(query, rns) {
  if (!rns.size) return new Map();
  const [campaigns, customer] = await Promise.all([
    query('Shared negative list impact (campaign_shared_set)',
      `SELECT campaign_shared_set.shared_set, campaign_shared_set.status, ${CAMPAIGN_FIELDS} FROM campaign_shared_set WHERE campaign_shared_set.shared_set IN (${quoteInList(rns)})`),
    query('Shared negative list impact (customer_negative_criterion)',
      "SELECT customer_negative_criterion.type, customer_negative_criterion.negative_keyword_list.shared_set, customer_negative_criterion.placement_list.shared_set FROM customer_negative_criterion WHERE customer_negative_criterion.type IN ('NEGATIVE_KEYWORD_LIST', 'PLACEMENT_LIST')"),
  ]);
  const lists = campaignLinks(rns, campaigns.ok && customer.ok);
  for (const row of campaigns.rows) {
    const link = row?.campaign_shared_set;
    if (normalizeStatus(link?.status, 'CampaignSharedSetStatus') !== 'REMOVED') {
      linkCampaign(lists.get(link?.shared_set), row);
    }
  }
  for (const row of customer.rows) {
    const rule = row?.customer_negative_criterion;
    const bucket = lists.get(rule?.negative_keyword_list?.shared_set || rule?.placement_list?.shared_set);
    if (bucket) bucket.isCustomerLevel = true;
  }
  return lists;
}

async function loadAssetLinks(query, rns, field) {
  if (!rns.size) return new Map();
  const isSet = field === 'asset_set';
  const statusType = isSet ? 'AssetSetLinkStatus' : 'AssetLinkStatus';
  const owners = isSet ? ['campaign', 'ad_group', 'customer'] : ['campaign', 'ad_group', 'asset_group', 'customer'];
  const inList = quoteInList(rns);
  const results = await Promise.all(owners.map(async owner => {
    const source = `${owner}_${field}`;
    const columns = owner === 'customer' ? '' : ', ' + CAMPAIGN_FIELDS;
    const result = await query(`Shared asset${isSet ? ' set' : ''} (${source})`,
      `SELECT ${source}.${field}, ${source}.status${columns} FROM ${source} WHERE ${source}.${field} IN (${inList})`);
    return { source, owner, ...result };
  }));
  const assets = campaignLinks(rns, results.every(result => result.ok));
  for (const { source, owner, rows } of results) {
    for (const row of rows) {
      const link = row?.[source];
      const bucket = assets.get(link?.[field]);
      if (!bucket || normalizeStatus(link?.status, statusType) === 'REMOVED') continue;
      if (owner === 'customer') bucket.isCustomerLevel = true;
      else linkCampaign(bucket, row);
    }
  }
  return assets;
}

// Spend has no status filter. Keep totals by campaign as well as by owner so
// a proposal touching both a budget and a campaign doesn't double-count spend.
async function loadOwnerSpend(query, rns, field, label) {
  const totals = new Map();
  if (!rns.size) return totals;
  const result = await query(`Trailing 30d ${label} spend`,
    `SELECT campaign.resource_name, campaign.name, campaign.${field}, metrics.cost_micros FROM campaign WHERE campaign.${field} IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`);
  if (!result.ok) return null;
  for (const row of result.rows) {
    const owner = row?.campaign?.[field];
    if (!owner) continue;
    const cost = Number(row?.metrics?.cost_micros || 0);
    const total = totals.get(owner) || { micros: 0, campaigns: new Map() };
    total.micros += cost;
    const rn = row.campaign.resource_name;
    if (rn) total.campaigns.set(rn, (total.campaigns.get(rn) || 0) + cost);
    totals.set(owner, total);
  }
  return totals;
}

async function loadAccountCampaigns(query) {
  const result = await query('Account-level affected campaigns',
    `SELECT ${CAMPAIGN_FIELDS} FROM campaign WHERE campaign.status != 'REMOVED' LIMIT 10000`);
  const active = new Map();
  for (const row of result.rows) {
    const campaign = extractCampaignSummary(row);
    if (campaign) active.set(campaign.resource_name, campaign);
  }
  return { ok: result.ok, active };
}

async function loadAccountSpend(query) {
  const result = await query('Trailing 30d account spend',
    'SELECT metrics.cost_micros FROM customer WHERE segments.date DURING LAST_30_DAYS');
  return { ok: result.ok, cost_micros: result.rows.reduce((sum, row) => sum + Number(row?.metrics?.cost_micros || 0), 0) };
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

  // Collect targets needed for shared-impact and spend queries
  const budgetRns = new Set();
  const portfolioRns = new Set();
  const sharedSetRns = new Set();
  const assetRns = new Set();
  const assetSetRns = new Set();
  let needAccount = false;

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
      needAccount = true;
      return { kind: 'conversion_action', targetRn: rn || `customers/${customerId}` };
    }

    if (ACCOUNT_LEVEL_ENTITIES.has(entity)) {
      needAccount = true;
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

  // Fetch independent reads together. Only membership can expand the set of
  // campaigns or turn a targeted lookup into a customer-wide one.
  const needsSpend = opMeta.some(m => !['new_create', 'non_spend', 'other'].includes(m.kind));
  const currencyRequest = needsSpend ? getAccountCurrencyCode(customer, { credentialKey, customerId }) : null;
  const [budgetCampaigns, portfolioCampaigns, sharedSetCampaigns, assetCampaigns, assetSetCampaigns] = await Promise.all([
    loadCampaignOwners(safeQuery, budgetRns, 'campaign_budget', 'Shared budget impact'),
    loadCampaignOwners(safeQuery, portfolioRns, 'bidding_strategy', 'Portfolio bidding strategy impact'),
    loadNegativeLists(safeQuery, sharedSetRns),
    loadAssetLinks(safeQuery, assetRns, 'asset'),
    loadAssetLinks(safeQuery, assetSetRns, 'asset_set'),
  ]);

  const campaignSpendNeeded = new Set(directCampaignRns);
  for (const links of [sharedSetCampaigns, assetCampaigns, assetSetCampaigns]) {
    for (const bucket of links.values()) {
      if (bucket.isCustomerLevel) needAccount = true;
      else if (bucket.ok) for (const rn of bucket.linkedRns) campaignSpendNeeded.add(rn);
    }
  }

  // A successful lookup with no rows means zero spend. A failed one stays null.
  async function spend(rns, label, select, key) {
    const costs = new Map();
    if (!rns.size) return costs;
    const result = await safeQuery(`Trailing 30d ${label} spend`,
      `SELECT ${select} WHERE ${key}.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`);
    if (!result.ok) return null;
    for (const row of result.rows) {
      const resource = key === 'ad_group_ad.ad' ? row?.ad_group_ad?.ad : row?.[key];
      const rn = resource?.resource_name;
      if (!rn) continue;
      const cost = costs.get(rn) || { cost_micros: 0 };
      cost.cost_micros += Number(row?.metrics?.cost_micros || 0);
      cost.name ||= resource.name || resource.keyword?.text || '';
      cost.campaignRn ||= row.campaign?.resource_name;
      cost.adGroupRn ||= row.ad_group?.resource_name;
      if (key === 'ad_group_ad.ad') {
        // A standalone ad can appear in several groups and campaigns.
        cost.campaignRns ??= new Set();
        cost.adGroupRns ??= new Set();
        if (row.campaign?.resource_name) cost.campaignRns.add(row.campaign.resource_name);
        if (row.ad_group?.resource_name) cost.adGroupRns.add(row.ad_group.resource_name);
      }
      if (resource.listing_group) {
        const { type, parent_ad_group_criterion } = resource.listing_group;
        if (type != null) cost.listingGroupType ||= normalizeStatus(type, 'ListingGroupType');
        cost.parentCriterionRn ||= parent_ad_group_criterion;
      }
      costs.set(rn, cost);
    }
    return costs;
  }

  const [
    currencyResult, accountCampaignsState, accountSpendState, budgetSpend, portfolioSpend,
    campaignSpendByRn, adGroupSpendByRn, adGroupAdSpendByRn, adSpendByRn,
    keywordSpendByRn, listingGroupSpendByRn, assetGroupSpendByRn,
  ] = await Promise.all([
    currencyRequest,
    needAccount ? loadAccountCampaigns(safeQuery) : null,
    needAccount ? loadAccountSpend(safeQuery) : null,
    loadOwnerSpend(safeQuery, budgetRns, 'campaign_budget', 'shared budget'),
    loadOwnerSpend(safeQuery, portfolioRns, 'bidding_strategy', 'portfolio bidding strategy'),
    spend(campaignSpendNeeded, 'campaign',
      'campaign.resource_name, campaign.id, campaign.name, metrics.cost_micros FROM campaign', 'campaign'),
    spend(directAdGroupRns, 'ad_group',
      'ad_group.resource_name, ad_group.name, campaign.resource_name, metrics.cost_micros FROM ad_group', 'ad_group'),
    spend(directAdGroupAdRns, 'ad_group_ad',
      'ad_group_ad.resource_name, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM ad_group_ad', 'ad_group_ad'),
    spend(directAdRns, 'ad',
      'ad_group_ad.ad.resource_name, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM ad_group_ad', 'ad_group_ad.ad'),
    spend(directKeywordCriterionRns, 'keyword',
      'ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM keyword_view', 'ad_group_criterion'),
    spend(directListingGroupCriterionRns, 'product_group',
      'ad_group_criterion.resource_name, ad_group_criterion.listing_group.type, ad_group_criterion.listing_group.parent_ad_group_criterion, ad_group.resource_name, campaign.resource_name, metrics.cost_micros FROM product_group_view', 'ad_group_criterion'),
    spend(directAssetGroupRns, 'asset_group',
      'asset_group.resource_name, asset_group.name, campaign.resource_name, metrics.cost_micros FROM asset_group', 'asset_group'),
  ]);

  const currency = currencyResult?.currency ?? null;
  if (!currency && currencyResult?.error) {
    warnings.unshift(`Account currency lookup failed (not available): ${currencyResult.error}`);
  }

  // Assemble per-operation shared_impact + trailing_30d_spend AND non-overlapping proposal-level summary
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

  const sharedImpact = (scope, bucket, extra = {}) => bucket?.ok
    ? { status: 'available', scope, ...extra, ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
    : { status: 'not_available', scope, reason: 'not available' };

  function accountImpact(scope) {
    const upperBound = scope === 'shared_negative_list' || scope === 'conversion_action';
    const info = { account_level: true };
    if (upperBound) {
      info.is_upper_bound = true;
      info.note = scope === 'conversion_action'
        ? 'Account-wide upper bound: actual affected campaigns depend on customer/campaign conversion goals, custom goals, and primary_for_goal settings (manager-owned conversion actions may also affect other accounts).'
        : 'Linked at the account level via customer_negative_criterion; all active campaigns in the account are shown as an upper bound.';
    }
    const micros = accountSpendState?.cost_micros;
    return {
      shared_impact: sharedImpact(scope, accountCampaignsState, info),
      trailing_30d_spend: accountSpendState?.ok
        ? makeAvailableSpend(micros, upperBound ? 'account_upper_bound' : 'account', `customers/${customerId}`, 'customer', {
            isUpperBound: upperBound, coverage: { level: 'account', costMicros: micros },
          })
        : makeUnavailableSpend(),
    };
  }

  function linkedImpact(meta, bucket, entity) {
    if (bucket?.isCustomerLevel) return accountImpact(meta.kind);
    const out = { shared_impact: sharedImpact(meta.kind, bucket) };
    if (!bucket?.ok || !campaignSpendByRn) {
      out.trailing_30d_spend = makeUnavailableSpend();
      return out;
    }
    const coverage = buildCampaignSetCoverage(bucket.linkedRns);
    let total = 0;
    for (const micros of coverage.campaignCosts.values()) total += micros;
    out.trailing_30d_spend = makeAvailableSpend(total, 'shared_campaigns', meta.targetRn, entity, {
      name: entity === 'shared_set' ? beforeRecords.get(meta.targetRn)?.name : '',
      coverage,
    });
    return out;
  }

  const perOperation = opMeta.map((meta, idx) => {
    const op = normalizedOps[idx];
    const out = {};
    const rn = meta.targetRn;
    const before = beforeRecords.get(rn);

    switch (meta.kind) {
      case 'shared_budget':
      case 'portfolio_bidding_strategy': {
        const isBudget = meta.kind === 'shared_budget';
        const bucket = (isBudget ? budgetCampaigns : portfolioCampaigns).get(rn);
        const costs = isBudget ? budgetSpend : portfolioSpend;
        const total = costs?.get(rn);
        out.shared_impact = sharedImpact(meta.kind, bucket);
        out.trailing_30d_spend = costs
          ? makeAvailableSpend(total?.micros || 0, 'shared_campaigns', rn, isBudget ? 'campaign_budget' : 'bidding_strategy', {
              name: before?.name || '',
              coverage: buildCampaignSetCoverage(bucket?.linkedRns || new Set(), total?.campaigns || new Map()),
            })
          : makeUnavailableSpend();
        break;
      }
      case 'shared_negative_list':
        return linkedImpact(meta, sharedSetCampaigns.get(rn), 'shared_set');
      case 'shared_asset':
        return linkedImpact(meta, assetCampaigns.get(rn), 'asset');
      case 'shared_asset_set':
        return linkedImpact(meta, assetSetCampaigns.get(rn), 'asset_set');
      case 'conversion_action':
      case 'account':
        return accountImpact(meta.kind);

      case 'campaign':
      case 'campaign_link': {
        const entry = campaignSpendByRn?.get(rn);
        out.trailing_30d_spend = campaignSpendByRn
          ? makeAvailableSpend(entry?.cost_micros || 0, 'campaign', rn, 'campaign', {
              name: entry?.name || before?.name || '',
              coverage: buildCampaignSetCoverage([rn]),
            })
          : makeUnavailableSpend();
        break;
      }
      case 'ad_group':
      case 'asset_group': {
        const costs = meta.kind === 'ad_group' ? adGroupSpendByRn : assetGroupSpendByRn;
        const entry = costs?.get(rn);
        const micros = entry?.cost_micros || 0;
        out.trailing_30d_spend = costs
          ? makeAvailableSpend(micros, meta.kind, rn, meta.kind, {
              name: entry?.name || before?.name || '',
              coverage: { level: meta.kind, rn, parentCampaignRn: entry?.campaignRn || before?.campaign || null, costMicros: micros },
            })
          : makeUnavailableSpend();
        break;
      }
      case 'ad': {
        const entry = adSpendByRn?.get(rn);
        const micros = entry?.cost_micros || 0;
        out.trailing_30d_spend = adSpendByRn
          ? makeAvailableSpend(micros, 'ad', rn, 'ad', {
              coverage: {
                level: 'ad', rn, costMicros: micros,
                parentCampaignRns: entry?.campaignRns || new Set(),
                parentAdGroupRns: entry?.adGroupRns || new Set(),
              },
            })
          : makeUnavailableSpend();
        break;
      }
      case 'ad_group_ad':
      case 'keyword_criterion':
      case 'listing_group_criterion': {
        const isAd = meta.kind === 'ad_group_ad';
        const isListing = meta.kind === 'listing_group_criterion';
        const costs = isAd ? adGroupAdSpendByRn : (isListing ? listingGroupSpendByRn : keywordSpendByRn);
        const entry = costs?.get(rn);
        const micros = entry?.cost_micros || 0;
        const parentAdGroupRn = entry?.adGroupRn || before?.ad_group ||
          parseParentFromComposite(rn, isAd ? 'adGroupAds' : 'adGroupCriteria', 'adGroups');
        const coverage = {
          level: 'ad_group_leaf', leafKind: meta.kind, rn, parentAdGroupRn, costMicros: micros,
          parentCampaignRn: entry?.campaignRn || beforeRecords.get(parentAdGroupRn)?.campaign || null,
        };
        if (isListing) {
          const listing = before?.listing_group;
          coverage.listingGroupType = entry?.listingGroupType || normalizeStatus(listing?.type, 'ListingGroupType');
          coverage.parentCriterionRn = entry?.parentCriterionRn || listing?.parent_ad_group_criterion || null;
        }
        const entity = isAd ? 'ad_group_ad' : 'ad_group_criterion';
        out.trailing_30d_spend = costs
          ? makeAvailableSpend(micros, entity, rn, entity, {
              name: meta.kind === 'keyword_criterion' ? entry?.name : '', coverage,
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

  // Cap per-entity spend detail and aggregate non-overlapping union total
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
