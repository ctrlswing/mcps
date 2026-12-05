/**
 * Phase 5 summary lookups for propose_changes:
 *   1. Shared impact: how many campaigns are affected and which, for shared budgets,
 *      portfolio bidding strategies, shared negative lists (via campaign_shared_set),
 *      shared assets/asset sets, conversion actions, and account-level changes.
 *   2. Trailing 30-day spend in the account currency (currency_code cached per credential+customer):
 *      - Strictly NO status filter so paused/removed items still show 30-day spend.
 *      - Budgets and shared items sum across all campaigns using them.
 *      - Per-entity detail is capped, with remaining entities summed into other_entities.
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
  'customer_conversion_goal',
  'customer_customizer',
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
  map.set(key, prev);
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
      const campRn = operation === 'create'
        ? op.resource?.campaign
        : (before?.campaign || parseParentFromComposite(rn, `${entity === 'campaign_criterion' ? 'campaignCriteria' : entity === 'campaign_asset' ? 'campaignAssets' : 'campaignAssetSets'}`, 'campaigns'));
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

    if (entity === 'ad_group_asset') {
      const agRn = operation === 'create'
        ? op.resource?.ad_group
        : parseParentFromComposite(rn, 'adGroupAssets', 'adGroups');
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
        if (before?.negative === true) {
          const agRn = before.ad_group || parseParentFromComposite(rn, 'adGroupCriteria', 'adGroups');
          if (isSafeRn(agRn)) {
            directAdGroupRns.add(agRn);
            return { kind: 'ad_group', targetRn: agRn };
          }
          return { kind: 'other', targetRn: rn };
        }
        if (before?.type === 'LISTING_GROUP') {
          directListingGroupCriterionRns.add(rn);
          return { kind: 'listing_group_criterion', targetRn: rn };
        }
        if (!before || before.type === 'KEYWORD') {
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

    return { kind: 'other', targetRn: rn };
  });

  // 2. Fetch currency code (cached per credential + customer) only if any op needs spend
  const needsAnySpend = opMeta.some(m => m.kind !== 'new_create' && m.kind !== 'other');
  let currency = null;
  if (needsAnySpend) {
    const currencyResult = await getAccountCurrencyCode(customer, { credentialKey, customerId });
    currency = currencyResult.currency;
    if (!currency && currencyResult.error) {
      warnings.push(`Account currency lookup failed (not available): ${currencyResult.error}`);
    }
  }

  // 3. Shared-impact membership lookups (NO metrics/date filter so 0-impression campaigns are included)
  const budgetCampaigns = new Map(); // budgetRn -> { ok, active: Map<campRn, summary>, allRns: Set<campRn> }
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
        budgetCampaigns.set(rn, { ok: res.ok, active: new Map(), allRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const bRn = row?.campaign?.campaign_budget;
          const camp = extractCampaignSummary(row);
          if (!bRn || !camp || !budgetCampaigns.has(bRn)) continue;
          const bucket = budgetCampaigns.get(bRn);
          bucket.allRns.add(camp.resource_name);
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
        portfolioCampaigns.set(rn, { ok: res.ok, active: new Map(), allRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const pRn = row?.campaign?.bidding_strategy;
          const camp = extractCampaignSummary(row);
          if (!pRn || !camp || !portfolioCampaigns.has(pRn)) continue;
          const bucket = portfolioCampaigns.get(pRn);
          bucket.allRns.add(camp.resource_name);
          if (camp.status !== 'REMOVED') bucket.active.set(camp.resource_name, camp);
        }
      }
    })());
  }

  if (sharedSetRns.size > 0) {
    sharedTasks.push((async () => {
      const rns = [...sharedSetRns];
      const res = await safeQuery(
        'Shared negative list impact (campaign_shared_set)',
        `SELECT campaign_shared_set.shared_set, campaign_shared_set.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign_shared_set WHERE campaign_shared_set.shared_set IN (${quoteInList(rns)})`
      );
      for (const rn of rns) {
        sharedSetCampaigns.set(rn, { ok: res.ok, active: new Map(), allRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const ssRn = row?.campaign_shared_set?.shared_set;
          const linkStatus = normalizeStatus(row?.campaign_shared_set?.status, 'CampaignSharedSetStatus');
          const camp = extractCampaignSummary(row);
          if (!ssRn || !camp || !sharedSetCampaigns.has(ssRn)) continue;
          const bucket = sharedSetCampaigns.get(ssRn);
          bucket.allRns.add(camp.resource_name);
          if (linkStatus !== 'REMOVED' && camp.status !== 'REMOVED') {
            bucket.active.set(camp.resource_name, camp);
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
          allRns: new Set(),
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
          const bucket = assetCampaigns.get(aRn);
          bucket.allRns.add(camp.resource_name);
          if (linkStatus !== 'REMOVED' && camp.status !== 'REMOVED') {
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
      const res = await safeQuery(
        'Shared asset set impact (campaign_asset_set)',
        `SELECT campaign_asset_set.asset_set, campaign_asset_set.status, campaign.resource_name, campaign.id, campaign.name, campaign.status FROM campaign_asset_set WHERE campaign_asset_set.asset_set IN (${quoteInList(rns)})`
      );
      for (const rn of rns) {
        assetSetCampaigns.set(rn, { ok: res.ok, active: new Map(), allRns: new Set() });
      }
      if (res.ok) {
        for (const row of res.rows) {
          const setRn = row?.campaign_asset_set?.asset_set;
          const linkStatus = normalizeStatus(row?.campaign_asset_set?.status, 'AssetSetLinkStatus');
          const camp = extractCampaignSummary(row);
          if (!setRn || !camp || !assetSetCampaigns.has(setRn)) continue;
          const bucket = assetSetCampaigns.get(setRn);
          bucket.allRns.add(camp.resource_name);
          if (linkStatus !== 'REMOVED' && camp.status !== 'REMOVED') {
            bucket.active.set(camp.resource_name, camp);
          }
        }
      }
    })());
  }

  await Promise.all(sharedTasks);

  // Fetch account-wide active campaigns if needed (conversion actions, account-level ops, customer-level shared assets)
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
  // Collect all campaign resource_names we need 30-day spend for (direct + shared lists/assets/asset sets)
  const campaignSpendNeeded = new Set(directCampaignRns);
  for (const bucket of sharedSetCampaigns.values()) {
    for (const cRn of bucket.allRns) campaignSpendNeeded.add(cRn);
  }
  for (const bucket of assetCampaigns.values()) {
    if (!bucket.isCustomerLevel) {
      for (const cRn of bucket.allRns) campaignSpendNeeded.add(cRn);
    }
  }
  for (const bucket of assetSetCampaigns.values()) {
    for (const cRn of bucket.allRns) campaignSpendNeeded.add(cRn);
  }

  const campaignSpendByRn = new Map();
  let campaignSpendOk = true;

  const budgetSpendByRn = new Map();
  let budgetSpendOk = true;

  const portfolioSpendByRn = new Map();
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
          if (bRn) {
            addCost(budgetSpendByRn, bRn, row?.metrics?.cost_micros, {
              entity: 'campaign_budget',
              name: beforeRecords.get(bRn)?.name || '',
            });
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
          if (pRn) {
            addCost(portfolioSpendByRn, pRn, row?.metrics?.cost_micros, {
              entity: 'bidding_strategy',
              name: beforeRecords.get(pRn)?.name || '',
            });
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
        `SELECT ad_group.resource_name, ad_group.name, metrics.cost_micros FROM ad_group WHERE ad_group.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group?.resource_name;
          if (rn) {
            addCost(adGroupSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group',
              name: row?.ad_group?.name || '',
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
        `SELECT ad_group_ad.resource_name, metrics.cost_micros FROM ad_group_ad WHERE ad_group_ad.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adGroupAdSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_ad?.resource_name;
          if (rn) {
            addCost(adGroupAdSpendByRn, rn, row?.metrics?.cost_micros, { entity: 'ad_group_ad' });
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
        `SELECT ad_group_ad.ad.resource_name, metrics.cost_micros FROM ad_group_ad WHERE ad_group_ad.ad.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      adSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_ad?.ad?.resource_name;
          if (rn) {
            addCost(adSpendByRn, rn, row?.metrics?.cost_micros, { entity: 'ad' });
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
        `SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, metrics.cost_micros FROM keyword_view WHERE ad_group_criterion.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      keywordSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_criterion?.resource_name;
          if (rn) {
            addCost(keywordSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'ad_group_criterion',
              name: row?.ad_group_criterion?.keyword?.text || '',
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
        `SELECT ad_group_criterion.resource_name, metrics.cost_micros FROM product_group_view WHERE ad_group_criterion.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      listingGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.ad_group_criterion?.resource_name;
          if (rn) {
            addCost(listingGroupSpendByRn, rn, row?.metrics?.cost_micros, { entity: 'ad_group_criterion' });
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
        `SELECT asset_group.resource_name, asset_group.name, metrics.cost_micros FROM asset_group WHERE asset_group.resource_name IN (${quoteInList(rns)}) AND segments.date DURING LAST_30_DAYS`
      );
      assetGroupSpendOk = res.ok;
      if (res.ok) {
        for (const row of res.rows) {
          const rn = row?.asset_group?.resource_name;
          if (rn) {
            addCost(assetGroupSpendByRn, rn, row?.metrics?.cost_micros, {
              entity: 'asset_group',
              name: row?.asset_group?.name || '',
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

  // 5. Assemble per-operation shared_impact + trailing_30d_spend AND deduplicated proposal-level spend summary
  const summaryEntities = new Map(); // dedupeKey -> { entity, resource_name, name, cost_micros }
  let anySpendAvailable = false;
  let anySpendUnavailable = false;

  const makeAvailableSpend = (costMicros, scope, dedupeKey, entityLabel, name = '') => {
    if (!currency) {
      anySpendUnavailable = true;
      return { status: 'not_available', reason: 'not available' };
    }
    anySpendAvailable = true;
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
    };
  };

  const makeUnavailableSpend = () => {
    anySpendUnavailable = true;
    return { status: 'not_available', reason: 'not available' };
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
        out.trailing_30d_spend = budgetSpendOk
          ? makeAvailableSpend(
              budgetSpendByRn.get(meta.targetRn)?.cost_micros || 0,
              'shared_campaigns',
              meta.targetRn,
              'campaign_budget',
              beforeRecords.get(meta.targetRn)?.name || ''
            )
          : makeUnavailableSpend();
        break;
      }

      case 'portfolio_bidding_strategy': {
        const bucket = portfolioCampaigns.get(meta.targetRn);
        out.shared_impact = bucket?.ok
          ? { status: 'available', scope: 'portfolio_bidding_strategy', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'portfolio_bidding_strategy', reason: 'not available' };
        out.trailing_30d_spend = portfolioSpendOk
          ? makeAvailableSpend(
              portfolioSpendByRn.get(meta.targetRn)?.cost_micros || 0,
              'shared_campaigns',
              meta.targetRn,
              'bidding_strategy',
              beforeRecords.get(meta.targetRn)?.name || ''
            )
          : makeUnavailableSpend();
        break;
      }

      case 'shared_negative_list': {
        const bucket = sharedSetCampaigns.get(meta.targetRn);
        out.shared_impact = bucket?.ok
          ? { status: 'available', scope: 'shared_negative_list', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'shared_negative_list', reason: 'not available' };
        out.trailing_30d_spend = (bucket?.ok && campaignSpendOk)
          ? makeAvailableSpend(
              sumCampaignSpendForSet(bucket.allRns),
              'shared_campaigns',
              meta.targetRn,
              'shared_set',
              beforeRecords.get(meta.targetRn)?.name || ''
            )
          : makeUnavailableSpend();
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
            ? makeAvailableSpend(accountSpendState.cost_micros, 'account', `customers/${customerId}`, 'customer')
            : makeUnavailableSpend();
        } else {
          out.shared_impact = bucket.ok
            ? { status: 'available', scope: 'shared_asset', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
            : { status: 'not_available', scope: 'shared_asset', reason: 'not available' };
          out.trailing_30d_spend = (bucket.ok && campaignSpendOk)
            ? makeAvailableSpend(sumCampaignSpendForSet(bucket.allRns), 'shared_campaigns', meta.targetRn, 'asset')
            : makeUnavailableSpend();
        }
        break;
      }

      case 'shared_asset_set': {
        const bucket = assetSetCampaigns.get(meta.targetRn);
        out.shared_impact = bucket?.ok
          ? { status: 'available', scope: 'shared_asset_set', ...formatCampaignList(bucket.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope: 'shared_asset_set', reason: 'not available' };
        out.trailing_30d_spend = (bucket?.ok && campaignSpendOk)
          ? makeAvailableSpend(sumCampaignSpendForSet(bucket.allRns), 'shared_campaigns', meta.targetRn, 'asset_set')
          : makeUnavailableSpend();
        break;
      }

      case 'conversion_action':
      case 'account': {
        const scope = meta.kind === 'conversion_action' ? 'conversion_action' : 'account';
        out.shared_impact = accountCampaignsState?.ok
          ? { status: 'available', scope, ...formatCampaignList(accountCampaignsState.active, maxSharedCampaignsDetail) }
          : { status: 'not_available', scope, reason: 'not available' };
        out.trailing_30d_spend = accountSpendState?.ok
          ? makeAvailableSpend(accountSpendState.cost_micros, 'account', `customers/${customerId}`, 'customer')
          : makeUnavailableSpend();
        break;
      }

      case 'campaign':
      case 'campaign_link': {
        const entry = campaignSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = campaignSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'campaign', meta.targetRn, 'campaign', entry?.name || beforeRecords.get(meta.targetRn)?.name || '')
          : makeUnavailableSpend();
        break;
      }

      case 'ad_group': {
        const entry = adGroupSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = adGroupSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'ad_group', meta.targetRn, 'ad_group', entry?.name || beforeRecords.get(meta.targetRn)?.name || '')
          : makeUnavailableSpend();
        break;
      }

      case 'ad_group_ad': {
        const entry = adGroupAdSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = adGroupAdSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'ad_group_ad', meta.targetRn, 'ad_group_ad')
          : makeUnavailableSpend();
        break;
      }

      case 'ad': {
        const entry = adSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = adSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'ad', meta.targetRn, 'ad')
          : makeUnavailableSpend();
        break;
      }

      case 'keyword_criterion': {
        const entry = keywordSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = keywordSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'ad_group_criterion', meta.targetRn, 'ad_group_criterion', entry?.name || '')
          : makeUnavailableSpend();
        break;
      }

      case 'listing_group_criterion': {
        const entry = listingGroupSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = listingGroupSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'ad_group_criterion', meta.targetRn, 'ad_group_criterion')
          : makeUnavailableSpend();
        break;
      }

      case 'asset_group': {
        const entry = assetGroupSpendByRn.get(meta.targetRn);
        out.trailing_30d_spend = assetGroupSpendOk
          ? makeAvailableSpend(entry?.cost_micros || 0, 'asset_group', meta.targetRn, 'asset_group', entry?.name || beforeRecords.get(meta.targetRn)?.name || '')
          : makeUnavailableSpend();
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

  // 6. Cap per-entity spend detail, rolling the remainder into other_entities
  const sortedEntities = [...summaryEntities.values()].sort((a, b) => b.cost_micros - a.cost_micros);
  const detailedEntities = sortedEntities.slice(0, maxSpendEntitiesDetail);
  const remainderEntities = sortedEntities.slice(maxSpendEntitiesDetail);
  const totalCostMicros = sortedEntities.reduce((sum, e) => sum + e.cost_micros, 0);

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
    const otherCostMicros = remainderEntities.reduce((sum, e) => sum + e.cost_micros, 0);
    spendSummary = {
      status: anySpendUnavailable ? 'partial' : 'available',
      currency,
      total_amount: microsToCurrencyAmount(totalCostMicros),
      total_cost_micros: totalCostMicros,
      entities: detailedEntities,
      ...(remainderEntities.length > 0
        ? {
            other_entities: {
              count: remainderEntities.length,
              amount: microsToCurrencyAmount(otherCostMicros),
              cost_micros: otherCostMicros,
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
